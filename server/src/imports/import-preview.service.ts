import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { SessionService, type Identity } from '../auth/session.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WechatBillParser } from './wechat-bill-parser.js';
import type { ParsedImportRow } from './import-types.js';
import {
  REVIEW_STAGING_VERSION, REVIEWABLE_STAGING_VERSIONS, SOURCE_TYPE, canonicalCorrections, effectiveValues, emptyCounts, markDuplicates, reviewOf, reviewView,
  sourceKeyOf, stagedAliasKey, stagedTransactionId, type Corrections, type Decision, type DecisionSource, type DuplicateReason, type ReviewCounts,
  type ReviewState, type StagedPreview,
} from './import-review.js';

const TTL = 24 * 60 * 60 * 1000;
const EVIDENCE_LOOKUP_CHUNK = 500;

export type PreviewPage = { offset: number; limit: number }
  | { number: number; limit: number; filter: 'all' | 'review' | 'auto' | 'confirmed' };

export interface RowUpdate {
  readonly version: number;
  readonly source: { readonly sheet: string; readonly row: number };
  readonly corrections?: Corrections | null;
  readonly duplicateOverride?: boolean;
  readonly decision?: Decision;
  readonly saveMerchantAlias?: boolean;
}

interface StoredRow {
  ordinal: number; data: unknown; sourceKey: string | null; duplicate: string | null; duplicateOf: number | null;
  duplicateOverride: boolean; decision: string | null; decisionSource?: string | null; corrections: unknown;
  aliasMerchant?: string | null; aliasVersion?: number | null;
}
const stateOf = (row: StoredRow): ReviewState => ({ data: row.data as StagedPreview, sourceKey: row.sourceKey,
  duplicate: row.duplicate as DuplicateReason | null, duplicateOf: row.duplicateOf, duplicateOverride: row.duplicateOverride,
  decision: row.decision as Decision | null, decisionSource: (row.decisionSource as DecisionSource | null) ?? null,
  corrections: row.corrections as Corrections | null,
  alias: row.aliasMerchant != null && row.aliasVersion != null ? { merchant: row.aliasMerchant, version: row.aliasVersion } : null });
/** Batches staged by the #65 service have no duplicate detection or review state and cannot be reviewed. */
const reviewable = (summary: unknown) => !!summary && typeof summary === 'object'
  && REVIEWABLE_STAGING_VERSIONS.includes((summary as { stagingVersion: number }).stagingVersion);
const conflict = (code: string, message: string) => new ConflictException({ code, message });
/**
 * #94: the rows the batch default pass may decide — undecided, nothing wrong with them, and not edited by the user.
 * Shared by the count shown before the pass and the pass itself, so the number on screen is the number it writes.
 */
const defaultableRow = (userId: string, batchId: string): Prisma.ImportRowWhereInput => ({ batchId, userId, decision: null,
  duplicate: null, sourceKey: { not: null }, corrections: { equals: Prisma.AnyNull },
  data: { path: '$.kind', equals: 'ready' } });
/** #94: rows the review list still asks about — duplicates, unparsable, special states and edited-but-undecided. */
const reviewScope: Prisma.ImportRowWhereInput = { OR: [
  { duplicate: { not: null } },
  { corrections: { not: Prisma.DbNull } },
  { data: { path: '$.kind', equals: 'invalid' } },
  { data: { path: '$.kind', equals: 'needs_confirmation' } },
] };
/** #94: which rows a bulk action covers when the user has not named them one by one. */
export type BulkScope = 'review' | 'auto' | 'confirmed' | 'all';
export type BulkDecision = 'include' | 'skip';
const scopeWhere = (userId: string, batchId: string, scope: BulkScope): Prisma.ImportRowWhereInput => {
  const owner = { batchId, userId };
  if (scope === 'auto') return { ...owner, decision: 'include', decisionSource: 'auto' };
  if (scope === 'confirmed') return { ...owner, decisionSource: 'user' };
  if (scope === 'all') return owner;
  return { ...owner, decision: null, OR: reviewScope.OR };
};
type SelectedTotals = { count: number; incomeMinor: bigint; expenseMinor: bigint };
const emptySelection = (): SelectedTotals => ({ count: 0, incomeMinor: 0n, expenseMinor: 0n });
function adjustSelection(totals: SelectedTotals, state: ReviewState, change: 1 | -1) {
  if (state.decision !== 'include') return;
  const { amountMinor, direction } = effectiveValues(state);
  if (amountMinor === null || (direction !== 'income' && direction !== 'expense')) {
    throw new ServiceUnavailableException();
  }
  totals.count += change;
  const field = direction === 'income' ? 'incomeMinor' : 'expenseMinor';
  totals[field] += BigInt(amountMinor) * BigInt(change);
}
const storeSelection = (totals: SelectedTotals, version: number) => ({
  version, count: totals.count, incomeMinor: String(totals.incomeMinor), expenseMinor: String(totals.expenseMinor),
});
const yuan = (minor: bigint) => `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const PRISMA_CATEGORIES = new Map([
  ['P1001', 'connection'], ['P1002', 'connection'], ['P1017', 'connection'],
  ['P2002', 'constraint'], ['P2003', 'constraint'], ['P2024', 'timeout'], ['P2028', 'transaction'], ['P2034', 'transaction'],
]);
export function previewRow(row: ParsedImportRow, sourceColumns: Readonly<Record<string, string>>): Prisma.InputJsonValue {
  // Invalid rows need the known source fields for later correction; never retain unrelated spreadsheet columns.
  const sourceFields = row.kind === 'invalid' ? Object.fromEntries(Object.entries(sourceColumns)
    .filter(([, column]) => Object.hasOwn(row.raw, column)).map(([field, column]) => [field, row.raw[column]!])) : null;
  return { kind: row.kind, source: row.source, normalized: row.normalized, problems: row.problems,
    sourceFields, sourceTime: row.kind === 'invalid' ? row.sourceTime : null } as unknown as Prisma.InputJsonValue;
}

@Injectable()
export class ImportPreviewService {
  private readonly logger = new Logger(ImportPreviewService.name);
  private readonly parser = new WechatBillParser();
  private readonly pending = new Set<string>();
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) {}

  private async tx<T>(identity: Identity, operation: 'upload_check' | 'upload_save' | 'preview_read' | 'cancel' | 'row_update' | 'apply_defaults' | 'bulk_skip' | 'bulk_decide',
    fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    let stage: 'begin' | 'authorize' | 'operation' | 'commit' = 'begin';
    try {
      return await this.prisma.$transaction(async (tx) => {
        stage = 'authorize';
        await this.sessions.authorizeWrite(tx, identity);
        stage = 'operation';
        const result = await fn(tx);
        stage = 'commit';
        return result;
      }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 30000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // A concurrent request committed the same row-update key first; retrying with that key replays or conflicts.
      if (operation === 'row_update' && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw conflict('REQUEST_IN_PROGRESS', '同一请求正在处理，请使用原键重试');
      }
      // Never emit error.message, cause, SQL, parameters, identifiers, fingerprints or credentials.
      const category = error instanceof Prisma.PrismaClientInitializationError ? 'connection'
        : error instanceof Prisma.PrismaClientKnownRequestError ? PRISMA_CATEGORIES.get(error.code) ?? 'prisma_known'
          : error instanceof Prisma.PrismaClientUnknownRequestError ? 'prisma_unknown' : 'unexpected';
      this.logger.warn(`IMPORT_TRANSACTION_FAILED operation=${operation} stage=${stage} category=${category}`);
      throw new ServiceUnavailableException();
    }
  }

  private async previous(tx: Prisma.TransactionClient, userId: string, op: string, keyHash: string, fingerprint: string) {
    const previous = await tx.importOperation.findUnique({ where: { userId_operation_keyHash: { userId, operation: op, keyHash } } });
    if (!previous) return null;
    if (previous.fingerprint !== fingerprint) throw conflict('IDEMPOTENCY_CONFLICT', '请求标识与原操作不一致');
    return previous;
  }

  private state(batch: { id: string; state: string; version: number; createdAt: Date; expiresAt: Date; summary: unknown }) {
    // Availability is gated until every deletion instance supports import cleanup.
    return { id: batch.id, state: batch.state === 'preview_ready' && batch.expiresAt <= new Date() ? 'expired' : batch.state,
      version: batch.version, createdAt: batch.createdAt.toISOString(), expiresAt: batch.expiresAt.toISOString(),
      duplicateDetection: reviewable(batch.summary) ? 'complete' : 'unavailable',
      confirmationAvailable: process.env.IMPORT_CONFIRM_ENABLED === 'true' && batch.state === 'preview_ready'
        && batch.expiresAt > new Date() && reviewable(batch.summary) };
  }

  /** Source digests, in-file/history duplicates and initial review counts for freshly parsed rows. */
  private async detect(tx: Prisma.TransactionClient, userId: string, rows: readonly StagedPreview[], transactionColumn: string | undefined) {
    const keys = rows.map((data) => { const id = stagedTransactionId(data, transactionColumn); return id === null ? null : sourceKeyOf(id); });
    const unique = [...new Set(keys.filter((key): key is string => key !== null))];
    const history = new Set<string>();
    for (let start = 0; start < unique.length; start += EVIDENCE_LOOKUP_CHUNK) {
      const found = await tx.importSourceEvidence.findMany({ where: { userId, sourceType: SOURCE_TYPE,
        sourceKey: { in: unique.slice(start, start + EVIDENCE_LOOKUP_CHUNK) } }, select: { sourceKey: true, entryId: true } });
      if (found.length === 0) continue;
      // #118: 判重复的依据是「这个来源还有没有活着的账目」，不是「有没有证据」。
      // 证据故意保留（供审计），所以同一来源的账目全部删除后，证据仍在——若只看证据，
      // 用户删干净了也永远补不回来；只看链尾删除，结果又取决于先删哪一条。
      const alive = await this.aliveEntries(tx, userId, found.map((row) => row.entryId));
      for (const row of found) if (alive.has(row.entryId)) history.add(row.sourceKey);
    }
    const marks = markDuplicates(keys, history), counts = emptyCounts();
    rows.forEach((data, ordinal) => {
      counts[reviewOf({ data, sourceKey: keys[ordinal] ?? null, ...marks[ordinal]!, duplicateOverride: false, decision: null, corrections: null }).bucket]++;
    });
    return { keys, marks, counts, duplicates: { inFile: marks.filter((mark) => mark.duplicate === 'in_file').length,
      history: marks.filter((mark) => mark.duplicate === 'history').length } };
  }

  /** 这些来源证据里，哪些对应的账目还活在账本上。 */
  private async aliveEntries(tx: Prisma.TransactionClient, userId: string, entryIds: readonly string[]) {
    const alive = new Set<string>();
    const unique = [...new Set(entryIds)];
    for (let start = 0; start < unique.length; start += EVIDENCE_LOOKUP_CHUNK) {
      const found = await tx.ledgerEntry.findMany({ where: { userId,
        id: { in: unique.slice(start, start + EVIDENCE_LOOKUP_CHUNK) } }, select: { id: true } });
      for (const row of found) alive.add(row.id);
    }
    return alive;
  }

  async upload(identity: Identity, key: string, bytes: Buffer, signal?: AbortSignal) {
    const keyHash = digestIdempotencyKey(key);
    const fingerprint = createHash('sha256').update('import-upload:v1\0').update(bytes).digest('hex');
    const pendingKey = `${identity.userId}:upload:${keyHash}`;
    if (this.pending.has(pendingKey)) throw conflict('REQUEST_IN_PROGRESS', '原上传仍在处理，请使用原键重试');
    this.pending.add(pendingKey);
    try {
      const old = await this.tx(identity, 'upload_check', async (tx) => {
        const previous = await this.previous(tx, identity.userId, 'upload', keyHash, fingerprint);
        return previous ? tx.importBatch.findUniqueOrThrow({ where: { id: previous.batchId } }) : null;
      });
      if (old) return this.state(old);
      const parsed = await this.parser.parse(bytes, { signal });
      return await this.tx(identity, 'upload_save', async (tx) => {
        const previous = await this.previous(tx, identity.userId, 'upload', keyHash, fingerprint);
        if (previous) return this.state(await tx.importBatch.findUniqueOrThrow({ where: { id: previous.batchId } }));
        const now = new Date();
        const staged = parsed.rows.map((row) => previewRow(row, parsed.sourceColumns));
        const detected = await this.detect(tx, identity.userId, staged as unknown as StagedPreview[], parsed.sourceColumns['transactionId']);
        const aliasKeys = staged.map((data) => stagedAliasKey(data as unknown as StagedPreview, parsed.sourceColumns['merchant']));
        const uniqueAliases = [...new Set(aliasKeys.filter((key): key is string => key !== null))];
        const aliases = new Map<string, { merchant: string; version: number }>();
        for (let start = 0; start < uniqueAliases.length; start += EVIDENCE_LOOKUP_CHUNK) {
          const found = await tx.importMerchantAlias.findMany({ where: { userId: identity.userId, sourceType: SOURCE_TYPE,
            aliasKey: { in: uniqueAliases.slice(start, start + EVIDENCE_LOOKUP_CHUNK) } }, select: { aliasKey: true, merchant: true, version: true } });
          for (const alias of found) aliases.set(alias.aliasKey, alias);
        }
        const batch = await tx.importBatch.create({ data: { id: randomBytes(16).toString('hex'), userId: identity.userId,
          state: 'preview_ready', version: 1, createdAt: now, expiresAt: new Date(now.getTime() + TTL),
          summary: { ...parsed.summary, sourceFormat: parsed.format, stagingVersion: REVIEW_STAGING_VERSION,
            duplicates: detected.duplicates, review: detected.counts, selected: storeSelection(emptySelection(), 1) } as Prisma.InputJsonValue } });
        for (let start = 0; start < staged.length; start += 100) {
          await tx.importRow.createMany({ data: staged.slice(start, start + 100).map((data, index) => {
            const ordinal = start + index, aliasKey = aliasKeys[ordinal] ?? null;
            const alias = aliasKey === null ? undefined : aliases.get(aliasKey);
            return { batchId: batch.id, userId: identity.userId, ordinal, data,
              sourceKey: detected.keys[ordinal] ?? null, ...detected.marks[ordinal]!,
              aliasKey, aliasMerchant: alias?.merchant ?? null, aliasVersion: alias?.version ?? null };
          }) });
        }
        // 上传即套用一次默认决策：没有异常的行直接落成「自动」，用户不用再手动点「自动确认这 N 行」。
        // 判据与 applyDefaults 完全一致（defaultableRow），重复、待确认、无法解析的行一律保持原样。
        const applied = await tx.importRow.updateMany({
          where: defaultableRow(identity.userId, batch.id),
          data: { decision: 'include', decisionSource: 'auto' },
        });
        let version = 1;
        let summary = batch.summary as Record<string, unknown>;
        if (applied.count > 0) {
          version = 2;
          const totals = await this.selectionTotals(tx, { ...batch, summary: { ...summary, selected: undefined } });
          summary = { ...summary, selected: storeSelection(totals, version) };
          await tx.importBatch.update({
            where: { id: batch.id },
            data: { version, summary: summary as Prisma.InputJsonValue },
          });
        }
        await tx.importOperation.create({ data: { userId: identity.userId, operation: 'upload', keyHash, fingerprint,
          batchId: batch.id, resultVersion: version } });
        return this.state({ ...batch, version, summary });
      });
    } finally { this.pending.delete(pendingKey); }
  }

  confirmedCount(identity: Identity) {
    return this.tx(identity, 'preview_read', async (tx) => ({
      count: await tx.importBatch.count({ where: { userId: identity.userId, state: 'confirmed' } }),
    }));
  }

  private async selectionTotals(
    tx: Prisma.TransactionClient, batch: { id: string; userId: string; version: number; summary: unknown },
  ): Promise<SelectedTotals> {
    const saved = (batch.summary as { selected?: ReturnType<typeof storeSelection> } | null)?.selected;
    // Older services preserve unknown summary fields but invalidate their version when changing a row.
    if (saved?.version === batch.version && Number.isInteger(saved.count) && saved.count >= 0 && saved.count <= 10000
      && typeof saved.incomeMinor === 'string' && /^\d{1,16}$/.test(saved.incomeMinor)
      && typeof saved.expenseMinor === 'string' && /^\d{1,16}$/.test(saved.expenseMinor)) {
      return { count: saved.count, incomeMinor: BigInt(saved.incomeMinor), expenseMinor: BigInt(saved.expenseMinor) };
    }
    const rows = await tx.importRow.findMany({ where: { batchId: batch.id, userId: batch.userId, decision: 'include' }, take: 10001 });
    if (rows.length > 10000) throw new ServiceUnavailableException();
    const totals = emptySelection();
    for (const row of rows) adjustSelection(totals, stateOf(row), 1);
    return totals;
  }

  async get(identity: Identity, id: string, version: number, selection: PreviewPage) {
    return this.tx(identity, 'preview_read', async (tx) => {
      // Prevent cancellation or expiry cleanup from changing the batch between its header and row queries.
      await tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${id} AND user_id = ${identity.userId} FOR UPDATE`;
      const batch = await tx.importBatch.findFirst({ where: { id, userId: identity.userId } });
      if (!batch) throw new NotFoundException();
      const state = this.state(batch);
      if (state.state !== 'preview_ready') return { ...state, rows: [] };
      if (version !== batch.version) throw new ConflictException({
        code: 'IMPORT_VERSION_CONFLICT', message: '预览版本已变更，请重新读取',
        details: { currentVersion: batch.version },
      });
      const { limit } = selection;
      const owner = { batchId: id, userId: identity.userId };
      let where: Prisma.ImportRowWhereInput;
      let pagination: { page: number; limit: number; totalRows: number; reviewRows: number } | undefined;
      if ('number' in selection) {
        // #94: "待核对" means still waiting for the user — anything undecided that is not a plain default.
        // A decided row keeps its anomaly in the all/auto lists.
        const review: Prisma.ImportRowWhereInput = { ...owner, decision: null, OR: [
          { duplicate: { not: null } },
          { corrections: { not: Prisma.DbNull } },
          { data: { path: '$.kind', equals: 'invalid' } },
          { data: { path: '$.kind', equals: 'needs_confirmation' } },
        ] };
        // #94: the rows the batch default pass decided, so the user can still find and change them.
        const auto: Prisma.ImportRowWhereInput = { ...owner, decision: 'include', decisionSource: 'auto' };
        // #94: everything the user has ruled on, whichever way, so they can revisit it.
        const confirmed: Prisma.ImportRowWhereInput = { ...owner, decisionSource: 'user' };
        const reviewRows = await tx.importRow.count({ where: review });
        const totalRows = selection.filter === 'review' ? reviewRows
          : selection.filter === 'auto' ? await tx.importRow.count({ where: auto })
            : selection.filter === 'confirmed' ? await tx.importRow.count({ where: confirmed })
              : await tx.importRow.count({ where: owner });
        const page = Math.min(selection.number, Math.max(1, Math.ceil(totalRows / limit)));
        pagination = { page, limit, totalRows, reviewRows };
        where = selection.filter === 'review' ? review
          : selection.filter === 'auto' ? auto : selection.filter === 'confirmed' ? confirmed : owner;
      } else {
        where = { ...owner, ordinal: { gte: selection.offset } };
      }
      const rows = await tx.importRow.findMany({ where, orderBy: { ordinal: 'asc' }, take: limit + 1,
        ...(pagination ? { skip: (pagination.page - 1) * limit } : {}) });
      const page = rows.slice(0, limit), nextOffset = rows.length > limit ? rows[limit]!.ordinal : null;
      const result = { ...state, summary: batch.summary, nextOffset, ...(pagination ? { pagination } : {}) };
      if (!reviewable(batch.summary)) return { ...result, rows: page.map((row) => ({ ...(row.data as object), ordinal: row.ordinal })) };
      const totals = await this.selectionTotals(tx, batch);
      // Categories live outside the batch and may be deleted after review; eligibility reflects the current ones.
      const states = page.map(stateOf);
      const ids = [...new Set(states.map((item) => effectiveValues(item).categoryId).filter((value): value is string => value !== null))];
      const categories = new Map(ids.length ? (await tx.category.findMany({ where: { userId: identity.userId, id: { in: ids } },
        select: { id: true, direction: true } })).map((category) => [category.id, category.direction]) : []);
      // #94: keep the decisions the default pass made apart from the ones the user made, and count what is left.
      const bySource = await tx.importRow.groupBy({ by: ['decision', 'decisionSource'], where: owner, _count: { _all: true } });
      let autoInclude = 0, userInclude = 0;
      for (const group of bySource) {
        if (group.decision !== 'include') continue;
        if (group.decisionSource === 'auto') autoInclude += group._count._all;
        else userInclude += group._count._all;
      }
      const pendingAuto = await tx.importRow.count({ where: defaultableRow(identity.userId, id) });
      const pendingClean = await tx.importRow.count({ where: { ...owner, decision: null, duplicate: null,
        data: { path: '$.kind', equals: 'ready' } } });
      // Edited but undecided: the default pass never touches these, so they are the user's to settle.
      const pendingEdited = Math.max(0, pendingClean - pendingAuto);
      const { selected: _storedSelection, ...summary } = batch.summary as Record<string, unknown>;
      return { ...result, summary: { ...summary,
        review: { ...(summary['review'] as ReviewCounts), autoInclude, userInclude, pendingAuto, pendingEdited } },
        selection: {
        count: totals.count, income: yuan(totals.incomeMinor), expense: yuan(totals.expenseMinor),
      }, rows: page.map((row, index) => {
        const { categoryId, direction } = effectiveValues(states[index]!);
        return reviewView(row.ordinal, states[index]!, { categoryAvailable: categoryId === null || (direction !== null && categories.get(categoryId) === direction) });
      }) };
    });
  }

  async cancel(identity: Identity, id: string, key: string, version: number) {
    const keyHash = digestIdempotencyKey(key), fingerprint = hash(JSON.stringify(['import-cancel:v1', id, version]));
    return this.tx(identity, 'cancel', async (tx) => {
      const previous = await this.previous(tx, identity.userId, 'cancel', keyHash, fingerprint);
      if (previous) return { id, state: 'cancelled', version: previous.resultVersion };
      const batch = await tx.importBatch.findFirst({ where: { id, userId: identity.userId } });
      if (!batch) throw new NotFoundException();
      if (batch.state !== 'preview_ready' || batch.expiresAt <= new Date() || batch.version !== version) {
        throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      }
      const now = new Date();
      const updated = await tx.importBatch.updateMany({ where: { id, userId: identity.userId, state: 'preview_ready',
        version, expiresAt: { gt: now } }, data: { state: 'cancelled', version: { increment: 1 }, terminalAt: now } });
      if (updated.count !== 1) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      await tx.importOperation.create({ data: { userId: identity.userId, operation: 'cancel', keyHash, fingerprint,
        batchId: id, resultVersion: version + 1 } });
      return { id, state: 'cancelled', version: version + 1 };
    });
  }

  /**
   * #94: write the default decision on rows nobody has decided and nothing is wrong with.
   * Only "include" is ever written: duplicate, unparsable and needing-confirmation rows stay undecided,
   * so confirmation still fails with IMPORT_DECISION_REQUIRED until the user rules on them.
   */
  async applyDefaults(identity: Identity, id: string, version: number, key: string) {
    const keyHash = digestIdempotencyKey(key), fingerprint = hash(JSON.stringify(['import-apply-defaults:v1', id, version]));
    return this.tx(identity, 'apply_defaults', async (tx) => {
      // Serialize with cancellation, expiry cleanup, row updates and confirmation of this batch.
      await tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${id} AND user_id = ${identity.userId} FOR UPDATE`;
      const previous = await this.previous(tx, identity.userId, 'apply_defaults', keyHash, fingerprint);
      if (previous) {
        return { id, version: previous.resultVersion, applied: (previous.receipt as { applied?: number } | null)?.applied ?? 0 };
      }
      const batch = await tx.importBatch.findFirst({ where: { id, userId: identity.userId } });
      if (!batch) throw new NotFoundException();
      if (batch.state !== 'preview_ready' || batch.expiresAt <= new Date()) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      if (!reviewable(batch.summary)) throw conflict('IMPORT_REVIEW_UNAVAILABLE', '该批次不支持逐行审阅，请重新上传');
      if (batch.version !== version) throw conflict('IMPORT_VERSION_CONFLICT', '预览版本已变更，请重新读取');
      // Rows the user has already touched stay undecided even when they would qualify: the user is mid-edit.
      const applied = await tx.importRow.updateMany({
        where: defaultableRow(identity.userId, id),
        data: { decision: 'include', decisionSource: 'auto' },
      });
      if (applied.count === 0) {
        await tx.importOperation.create({ data: { userId: identity.userId, operation: 'apply_defaults', keyHash, fingerprint,
          batchId: id, resultVersion: version, receipt: { applied: 0 } } });
        return { id, version, applied: 0 };
      }
      const summary = batch.summary as Record<string, unknown>;
      // The cached selection only covers persisted decisions, so recompute it from the stored rows.
      const totals = await this.selectionTotals(tx, { ...batch, summary: { ...summary, selected: undefined } });
      const updated = await tx.importBatch.updateMany({ where: { id, userId: identity.userId, state: 'preview_ready', version,
        expiresAt: { gt: new Date() } },
        data: { version: { increment: 1 }, summary: {
          ...summary, selected: storeSelection(totals, version + 1),
        } as Prisma.InputJsonValue } });
      if (updated.count !== 1) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      await tx.importOperation.create({ data: { userId: identity.userId, operation: 'apply_defaults', keyHash, fingerprint,
        batchId: id, resultVersion: version + 1, receipt: { applied: applied.count } } });
      return { id, version: version + 1, applied: applied.count };
    });
  }

  /**
   * #94: apply one decision to many rows at once. `skip` is allowed on any row; `include` only on rows that
   * can actually become an entry, and the rest are reported as `blocked` so the UI can explain why. Rows the
   * user already decided can be re-decided here, which is what keeps the 「已确认」 list editable.
   */
  async bulkDecide(identity: Identity, id: string, version: number, key: string, decision: BulkDecision,
    options: { scope?: BulkScope; ordinals?: number[]; except?: number[] } = {}) {
    const scope = options.scope ?? 'review';
    const { ordinals, except } = options;
    const keyHash = digestIdempotencyKey(key);
    const fingerprint = hash(JSON.stringify(['import-bulk-decide:v1', id, version, decision, scope,
      ordinals ?? null, except ?? null]));
    return this.tx(identity, 'bulk_decide', async (tx) => {
      // Serialize with cancellation, expiry cleanup, row updates and confirmation of this batch.
      await tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${id} AND user_id = ${identity.userId} FOR UPDATE`;
      const previous = await this.previous(tx, identity.userId, 'bulk_decide', keyHash, fingerprint);
      if (previous) {
        const receipt = (previous.receipt ?? {}) as { applied?: number; blocked?: number };
        return { id, version: previous.resultVersion, applied: receipt.applied ?? 0, blocked: receipt.blocked ?? 0 };
      }
      const batch = await tx.importBatch.findFirst({ where: { id, userId: identity.userId } });
      if (!batch) throw new NotFoundException();
      if (batch.state !== 'preview_ready' || batch.expiresAt <= new Date()) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      if (!reviewable(batch.summary)) throw conflict('IMPORT_REVIEW_UNAVAILABLE', '该批次不支持逐行审阅，请重新上传');
      if (batch.version !== version) throw conflict('IMPORT_VERSION_CONFLICT', '预览版本已变更，请重新读取');
      const where: Prisma.ImportRowWhereInput = { batchId: id, userId: identity.userId,
        ...(ordinals !== undefined ? { ordinal: { in: ordinals } }
          : { ...scopeWhere(identity.userId, id, scope), ...(except === undefined ? {} : { ordinal: { notIn: except } }) }) };
      const rows = await tx.importRow.findMany({ where });
      // Including a row that still has blockers would silently drop it, so those come back as blocked.
      const allowed = decision === 'skip' ? rows : rows.filter((row) => reviewOf(stateOf(row)).eligible);
      const blocked = rows.length - allowed.length;
      if (allowed.length === 0) {
        await tx.importOperation.create({ data: { userId: identity.userId, operation: 'bulk_decide', keyHash, fingerprint,
          batchId: id, resultVersion: version, receipt: { applied: 0, blocked } } });
        return { id, version, applied: 0, blocked };
      }
      const summary = batch.summary as Record<string, unknown> & { review: ReviewCounts };
      const counts = { ...summary.review };
      for (const row of allowed) counts[reviewOf(stateOf(row)).bucket]--;
      counts[decision] += allowed.length;
      const totals = await this.selectionTotals(tx, batch);
      const updated = await tx.importBatch.updateMany({ where: { id, userId: identity.userId, state: 'preview_ready', version,
        expiresAt: { gt: new Date() } },
        data: { version: { increment: 1 }, summary: {
          ...summary, review: counts, selected: storeSelection(totals, version + 1),
        } as Prisma.InputJsonValue } });
      if (updated.count !== 1) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      const applied = await tx.importRow.updateMany({ where: { batchId: id, userId: identity.userId,
        ordinal: { in: allowed.map((row) => row.ordinal) } },
        data: { decision, decisionSource: 'user' } });
      await tx.importOperation.create({ data: { userId: identity.userId, operation: 'bulk_decide', keyHash, fingerprint,
        batchId: id, resultVersion: version + 1, receipt: { applied: applied.count, blocked } } });
      return { id, version: version + 1, applied: applied.count, blocked };
    });
  }

  /** Kept for clients shipped before the three-tab review: identical to bulkDecide('skip', 'review'). */
  async bulkSkip(identity: Identity, id: string, version: number, key: string, ordinals?: number[], except?: number[]) {
    const result = await this.bulkDecide(identity, id, version, key, 'skip', { ordinals, except });
    return { id: result.id, version: result.version, skipped: result.applied };
  }

  /** Persist one row's corrections, duplicate override and decision. Never writes ledger entries or evidence. */
  async updateRow(identity: Identity, id: string, ordinal: number, key: string, update: RowUpdate) {
    const keyHash = digestIdempotencyKey(key);
    // Preserve fingerprints of pre-#68 operations when alias saving was not requested.
    const semantics: unknown[] = ['import-row:v1', id, ordinal, update.version, update.source.sheet, update.source.row,
      canonicalCorrections(update.corrections), update.duplicateOverride ?? null, update.decision ?? null];
    if (update.saveMerchantAlias === true) semantics.push(['saveMerchantAlias', true]);
    const fingerprint = hash(JSON.stringify(semantics));
    return this.tx(identity, 'row_update', async (tx) => {
      // Serialize review changes with cancellation, expiry cleanup and other row updates of this batch.
      await tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${id} AND user_id = ${identity.userId} FOR UPDATE`;
      const previous = await this.previous(tx, identity.userId, 'row_update', keyHash, fingerprint);
      if (previous) return { id, ordinal, version: previous.resultVersion,
        ...(previous.aliasOutcome != null ? { merchantAlias: { outcome: previous.aliasOutcome, version: previous.aliasVersion } } : {}) };
      const batch = await tx.importBatch.findFirst({ where: { id, userId: identity.userId } });
      if (!batch) throw new NotFoundException();
      if (batch.state !== 'preview_ready' || batch.expiresAt <= new Date()) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      if (!reviewable(batch.summary)) throw conflict('IMPORT_REVIEW_UNAVAILABLE', '该批次不支持逐行审阅，请重新上传');
      if (batch.version !== update.version) throw conflict('IMPORT_VERSION_CONFLICT', '预览版本已变更，请重新读取');
      const stored = await tx.importRow.findFirst({ where: { batchId: id, userId: identity.userId, ordinal } });
      if (!stored) throw new NotFoundException();
      if (update.saveMerchantAlias === true && (typeof update.corrections?.merchant !== 'string' || !update.corrections.merchant)) {
        throw new BadRequestException({ code: 'INVALID_REQUEST', message: '保存别名须同时提交非空的修正商户' });
      }
      if (update.saveMerchantAlias === true && stored.aliasKey == null) {
        throw conflict('MERCHANT_ALIAS_UNAVAILABLE', '该行没有可用于保存别名的原始商户，请重新上传或只改本次');
      }
      const before = stateOf(stored);
      if (before.data.source.sheet !== update.source.sheet || before.data.source.row !== update.source.row) {
        throw new BadRequestException({ code: 'INVALID_REQUEST', message: '行定位与预览不一致' });
      }
      if (update.duplicateOverride === true && before.duplicate === null) throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '该行不是重复项');
      const corrections = update.corrections === undefined ? before.corrections
        : update.corrections === null ? null : { ...before.corrections ?? {}, ...update.corrections };
      const after: ReviewState = { ...before, corrections, duplicateOverride: update.duplicateOverride ?? before.duplicateOverride,
        decision: update.decision ?? before.decision,
        // Any decision that reaches this method was made by the user, even when it keeps the default value.
        decisionSource: update.decision === undefined ? before.decisionSource : 'user' };
      const review = reviewOf(after);
      // Persisted state never holds an include decision on an ineligible row, whichever field the request changed.
      if (review.decision === 'include' && !review.eligible) {
        throw new ConflictException({ code: 'IMPORT_ROW_NOT_ELIGIBLE', message: '该行尚不满足入账条件', details: { blockers: review.blockers } });
      }
      const { categoryId, direction } = review.effective;
      if (categoryId !== null && (update.corrections !== undefined || review.decision === 'include')) {
        // Spec 03 §3.3: the category must belong to the user and match the effective direction; it is never replaced.
        const category = direction === null ? null : await tx.category.findFirst({ where: { id: categoryId, userId: identity.userId, direction },
          select: { id: true } });
        if (!category) throw new BadRequestException({ code: 'CATEGORY_UNAVAILABLE', message: '分类不可用' });
      }
      const summary = batch.summary as Record<string, unknown> & { review: ReviewCounts };
      const counts = { ...summary.review };
      counts[reviewOf(before).bucket]--; counts[review.bucket]++;
      const totals = await this.selectionTotals(tx, batch);
      adjustSelection(totals, before, -1);
      adjustSelection(totals, after, 1);
      // Re-check expiry at the atomic write: the batch may have expired since it was read.
      const updated = await tx.importBatch.updateMany({ where: { id, userId: identity.userId, state: 'preview_ready', version: update.version,
        expiresAt: { gt: new Date() } },
        data: { version: { increment: 1 }, summary: {
          ...summary, review: counts, selected: storeSelection(totals, update.version + 1),
        } as Prisma.InputJsonValue } });
      if (updated.count !== 1) throw conflict('IMPORT_VERSION_CONFLICT', '批次状态或版本已变更');
      await tx.importRow.update({ where: { batchId_ordinal: { batchId: id, ordinal } }, data: {
        corrections: after.corrections === null ? Prisma.DbNull : after.corrections as Prisma.InputJsonValue,
        duplicateOverride: after.duplicateOverride, decision: after.decision,
        decisionSource: after.decision === null ? null : after.decisionSource ?? 'user' } });
      const merchantAlias = update.saveMerchantAlias === true
        ? await this.saveAlias(tx, identity.userId, stored.aliasKey!, update.corrections!.merchant!) : null;
      await tx.importOperation.create({ data: { userId: identity.userId, operation: 'row_update', keyHash, fingerprint,
        batchId: id, resultVersion: update.version + 1,
        aliasOutcome: merchantAlias?.outcome ?? null, aliasVersion: merchantAlias?.version ?? null } });
      return { id, ordinal, version: update.version + 1, ...(merchantAlias ? { merchantAlias } : {}) };
    });
  }

  private async saveAlias(tx: Prisma.TransactionClient, userId: string, aliasKey: string, merchant: string) {
    // Every caller holds the owner's database row lock from SessionService.authorizeWrite in this same transaction.
    // This serializes saves across batches, sessions and instances, including the first insert of an absent alias.
    const where = { userId_sourceType_aliasKey: { userId, sourceType: SOURCE_TYPE, aliasKey } };
    const previous = await tx.importMerchantAlias.findUnique({ where });
    if (previous?.merchant === merchant) return { outcome: 'unchanged' as const, version: previous.version };
    const now = new Date();
    if (!previous) {
      await tx.importMerchantAlias.create({ data: { userId, sourceType: SOURCE_TYPE, aliasKey, merchant, version: 1, createdAt: now, updatedAt: now } });
      return { outcome: 'created' as const, version: 1 };
    }
    const replaced = await tx.importMerchantAlias.update({ where, data: { merchant, version: { increment: 1 }, updatedAt: now } });
    return { outcome: 'replaced' as const, version: replaced.version };
  }
}
