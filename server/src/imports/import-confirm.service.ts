import { ConflictException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { recordActivity } from '../engagement/activity.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { confirmCandidate } from './import-confirm-candidate.js';
import { REVIEWABLE_STAGING_VERSIONS, SOURCE_TYPE, type Corrections, type Decision, type DuplicateReason, type StagedPreview } from './import-review.js';

const id = () => randomBytes(16).toString('hex');
const conflict = (code: string, message: string) => new ConflictException({ code, message });
const fingerprint = (user: string, batch: string, version: number) => createHash('sha256').update(JSON.stringify(['import-confirm:v1', user, batch, version])).digest('hex');


/** Never replay malformed or partially corrupted storage as a successful receipt. */
function validReceipt(value: Prisma.JsonValue | null, batchId: string, version: number): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  if (Object.keys(receipt).length !== 3 || receipt['id'] !== batchId || receipt['version'] !== version + 1 || !Array.isArray(receipt['entries'])
    || receipt['entries'].length < 1 || receipt['entries'].length > 10000) return false;
  const ordinals = new Set<number>(), entries = new Set<string>(), evidence = new Set<string>();
  for (const item of receipt['entries'] as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const row = item as Record<string, unknown>;
    if (Object.keys(row).length !== 4 || typeof row['ordinal'] !== 'number' || !Number.isInteger(row['ordinal']) || row['ordinal'] < 0 || row['ordinal'] >= 10000
      || typeof row['entryId'] !== 'string' || !/^[a-f0-9]{32}$/.test(row['entryId'])
      || typeof row['evidenceId'] !== 'string' || !/^[a-f0-9]{32}$/.test(row['evidenceId']) || typeof row['override'] !== 'boolean'
      || ordinals.has(row['ordinal']) || entries.has(row['entryId']) || evidence.has(row['evidenceId'])) return false;
    ordinals.add(row['ordinal']); entries.add(row['entryId']); evidence.add(row['evidenceId']);
  }
  return true;
}

@Injectable()
export class ImportConfirmService {
  private readonly logger = new Logger(ImportConfirmService.name);
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) {}

  async confirm(identity: Identity, batchId: string, version: number, key: string) {
    const keyHash = digestIdempotencyKey(key), requestFingerprint = fingerprint(identity.userId, batchId, version);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.sessions.authorizeWrite(tx, identity);
        const previous = await tx.importOperation.findUnique({ where: { userId_operation_keyHash: {
          userId: identity.userId, operation: 'confirm', keyHash,
        } } });
        if (previous) {
          if (previous.requestFingerprint !== requestFingerprint) throw conflict('IDEMPOTENCY_CONFLICT', '请求标识与原操作不一致');
          if (!validReceipt(previous.receipt, batchId, version)) throw conflict('IDEMPOTENCY_RESULT_UNAVAILABLE', '原结果已不可恢复');
          return previous.receipt;
        }
        if (process.env.IMPORT_CONFIRM_ENABLED !== 'true') throw new ServiceUnavailableException();
        await tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${batchId} AND user_id = ${identity.userId} FOR UPDATE`;
        const batch = await tx.importBatch.findFirst({ where: { id: batchId, userId: identity.userId } });
        if (!batch) throw new NotFoundException();
        if (batch.state !== 'preview_ready' || batch.version !== version || batch.expiresAt <= new Date()) {
          throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
        }
        const summary = batch.summary as { stagingVersion?: unknown; total?: unknown } | null;
        if (typeof summary?.stagingVersion !== 'number' || !REVIEWABLE_STAGING_VERSIONS.includes(summary.stagingVersion)) throw conflict('IMPORT_REVIEW_UNAVAILABLE', '该批次不支持确认');
        const rows = await tx.importRow.findMany({ where: { batchId, userId: identity.userId }, orderBy: { ordinal: 'asc' } });
        if (typeof summary.total !== 'number' || !Number.isInteger(summary.total) || summary.total < 0 || summary.total > 10000
          || rows.length !== summary.total || rows.some((row, ordinal) => row.ordinal !== ordinal)) {
          throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '批次行数据不完整，请重新上传');
        }
        const candidates = rows.map((row) => ({ ordinal: row.ordinal, item: confirmCandidate({
          data: row.data as unknown as StagedPreview, sourceKey: row.sourceKey, duplicate: row.duplicate as DuplicateReason | null,
          duplicateOf: row.duplicateOf, duplicateOverride: row.duplicateOverride, decision: row.decision as Decision | null,
          corrections: row.corrections as unknown as Corrections | null,
          alias: row.aliasMerchant != null && row.aliasVersion != null ? { merchant: row.aliasMerchant, version: row.aliasVersion } : null,
        }) })).filter((row) => row.item !== null);
        if (!candidates.length) throw conflict('IMPORT_NOTHING_SELECTED', '没有选择入账的行');
        // The version is protected by the batch lock; persist a digest of every stored
        // decision and its effective data alongside the independently replayable request identity.
        const semanticFingerprint = createHash('sha256').update(JSON.stringify([requestFingerprint,
          rows.map((row) => [row.ordinal, row.decision, row.duplicate, row.duplicateOf, row.duplicateOverride, row.sourceKey, row.data, row.corrections, row.aliasMerchant, row.aliasVersion])])).digest('hex');
        const selected = candidates.flatMap(({ ordinal, item }) => item ? [{ ordinal, item }] : []);
        const categoryIds = [...new Set(selected.flatMap(({ item }) => item.categoryId ? [item.categoryId] : []))].sort();
        const categories = new Map<string, string>();
        for (let start = 0; start < categoryIds.length; start += 200) {
          const ids = categoryIds.slice(start, start + 200);
          const found = await tx.$queryRaw<Array<{ id: string; direction: string }>>`
            SELECT id, direction FROM categories WHERE user_id = ${identity.userId} AND id IN (${Prisma.join(ids)}) FOR SHARE`;
          for (const category of found) categories.set(category.id, category.direction);
        }
        for (const { item } of selected) if (item.categoryId && categories.get(item.categoryId) !== item.direction) {
          throw conflict('CATEGORY_UNAVAILABLE', '分类不可用');
        }
        const sourceKeys = [...new Set(selected.map(({ item }) => item.sourceKey))].sort();
        // Live entries determine duplicates. All evidence, including deleted entries' rows,
        // determines where the next explicit override can be appended to the chain.
        const activeSources = new Set<string>();
        const latest = new Map<string, number>();
        const released = new Map<string, string>();
        for (let start = 0; start < sourceKeys.length; start += 500) {
          const found = await tx.importSourceEvidence.findMany({ where: { userId: identity.userId,
            sourceType: SOURCE_TYPE, sourceKey: { in: sourceKeys.slice(start, start + 500) } },
            select: { id: true, sourceKey: true, occurrence: true, entryId: true } });
          if (found.length === 0) continue;
          const entryIds = [...new Set(found.map((row) => row.entryId))];
          const alive = new Set<string>();
          for (let at = 0; at < entryIds.length; at += 500) {
            const rows = await tx.ledgerEntry.findMany({ where: { userId: identity.userId,
              id: { in: entryIds.slice(at, at + 500) } }, select: { id: true } });
            for (const row of rows) alive.add(row.id);
          }
          for (const row of found) {
            latest.set(row.sourceKey, Math.max(latest.get(row.sourceKey) ?? -1, row.occurrence));
            if (alive.has(row.entryId)) activeSources.add(row.sourceKey);
            else if (row.occurrence === 0) released.set(row.sourceKey, row.id);
          }
        }
        const now = new Date();
        await recordActivity(tx, identity.userId, batchId, 'import');
        const entries: Prisma.LedgerEntryCreateManyInput[] = [];
        const audits: Prisma.LedgerAuditCreateManyInput[] = [];
        const evidence: Prisma.ImportSourceEvidenceCreateManyInput[] = [];
        const receipt: { ordinal: number; entryId: string; evidenceId: string; override: boolean }[] = [];
        // Stable source order avoids locking the same set of sources in opposite orders.
        selected.sort((a, b) => (a.item.sourceKey < b.item.sourceKey ? -1 : a.item.sourceKey > b.item.sourceKey ? 1 : 0) || a.ordinal - b.ordinal);
        const reuseUpdates: { id: string; entryId: string }[] = [];
        for (const { ordinal, item } of selected) {
          if (activeSources.has(item.sourceKey) && !item.override) throw conflict('IMPORT_SOURCE_CONFLICT', '来源已存在，请重新审阅');
          const reuseId = item.override ? undefined : released.get(item.sourceKey);
          const previous = latest.get(item.sourceKey) ?? -1;
          const occurrence = reuseId === undefined ? previous + 1 : 0, entryId = id(), evidenceId = reuseId ?? id();
          if (reuseId === undefined) latest.set(item.sourceKey, occurrence);
          activeSources.add(item.sourceKey);
          entries.push({ id: entryId, userId: identity.userId, amountMinor: item.amountMinor, direction: item.direction,
            categoryId: item.categoryId, occurredOn: new Date(`${item.occurredOn}T00:00:00.000Z`), merchant: item.merchant,
            note: item.note, source: 'wechat', createdAt: now, updatedAt: now });
          audits.push({ id: id(), entryId, userId: identity.userId, operation: 'create', source: 'wechat', createdAt: now });
          if (reuseId === undefined) {
            evidence.push({ id: evidenceId, userId: identity.userId, sourceType: SOURCE_TYPE, sourceKey: item.sourceKey,
              occurrence, previousOccurrence: occurrence ? occurrence - 1 : null, entryId, batchId, override: item.override, createdAt: now });
          } else {
            reuseUpdates.push({ id: reuseId, entryId });
          }
          receipt.push({ ordinal, entryId, evidenceId, override: item.override });
        }
        for (let start = 0; start < entries.length; start += 100) await tx.ledgerEntry.createMany({ data: entries.slice(start, start + 100) });
        for (let start = 0; start < audits.length; start += 100) await tx.ledgerAudit.createMany({ data: audits.slice(start, start + 100) });
        // 复用已释放的 occurrence=0 槽位：只改指向，occurrence 与 previous_occurrence 都不动，
        // 证据链的自引用外键与 CHECK 约束因此保持成立。
        for (const row of reuseUpdates) await tx.importSourceEvidence.update({ where: { id: row.id },
          data: { entryId: row.entryId, batchId, override: false, createdAt: now } });
        // Insert in source/occurrence order, preserving the evidence chain's self foreign key.
        for (let start = 0; start < evidence.length; start += 100) await tx.importSourceEvidence.createMany({ data: evidence.slice(start, start + 100) });
        receipt.sort((a, b) => a.ordinal - b.ordinal);
        const changed = await tx.importBatch.updateMany({ where: { id: batchId, userId: identity.userId, state: 'preview_ready',
          version, expiresAt: { gt: new Date() } }, data: { state: 'confirmed', version: { increment: 1 }, terminalAt: now,
          cleanedAt: now, summary: Prisma.DbNull } });
        if (changed.count !== 1) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
        await tx.importRow.deleteMany({ where: { batchId, userId: identity.userId } });
        await tx.importOperation.updateMany({ where: { batchId, userId: identity.userId }, data: { receipt: Prisma.DbNull, receiptExpiresAt: null } });
        const result = { id: batchId, version: version + 1, entries: receipt };
        await tx.importOperation.create({ data: { userId: identity.userId, operation: 'confirm', keyHash, fingerprint: semanticFingerprint,
          batchId, resultVersion: version + 1, receipt: result, requestFingerprint, receiptExpiresAt: new Date(Date.now() + 25 * 3600000) } });
        return result;
      }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 30000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw conflict('REQUEST_IN_PROGRESS', '操作或来源发生并发冲突，请使用原键重试');
      }
      this.logger.warn('IMPORT_CONFIRM_TRANSACTION_FAILED');
      throw new ServiceUnavailableException();
    }
  }
}
