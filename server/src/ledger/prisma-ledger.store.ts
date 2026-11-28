import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { recordActivity } from '../engagement/activity.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { businessDateAt } from './business-date.js';
import { formatMinorAmount } from './money.js';
import { LedgerProblem } from './ledger-problem.js';
import type {
  ClaimCreateEntryRequest,
  ClaimEditDeleteRequest,
  CreateLedgerEntryRecord,
  IdempotencyClaim,
  LedgerDeleteRecord,
  LedgerDeleteResult,
  LedgerEntryResult,
  LedgerTransaction,
  LedgerTransactionScope,
} from './ledger-store.js';
import { LedgerStore } from './ledger-store.js';
import { fingerprintCreateEntry, fingerprintCreateEntryV2, fingerprintInstallment, EDIT_ENTRY_OPERATION, DELETE_ENTRY_OPERATION } from './ledger-idempotency.js';
import type { NormalizedEditEntry } from './edit-entry.dto.js';
import { LEDGER_SCENES, LEDGER_SOURCES, type LedgerScene, type LedgerSource } from './create-entry.dto.js';
import { INSTALLMENT_OPERATION, legacyInstallmentPlan, type InstallmentPlan, type InstallmentResult } from './installment.js';

// 回执可能因旧版本或人工修数写入非法枚举；损坏回执不能当成成功结果重放。
export function validLedgerReceiptFields(scene: unknown, source: unknown): boolean {
  return (scene === null || (typeof scene === 'string' && LEDGER_SCENES.includes(scene as LedgerScene)))
    && typeof source === 'string' && LEDGER_SOURCES.includes(source as LedgerSource);
}

const id = (): string => randomBytes(16).toString('hex');

interface InstallmentWrite {
  keyDigest: string;
  fingerprint: string;
  plan: InstallmentPlan;
  now: Date;
}

function entryData(record: CreateLedgerEntryRecord) {
  return {
    id: record.id,
    userId: record.ownerId,
    amountMinor: record.amountMinor,
    direction: record.direction,
    categoryId: record.categoryId,
    scene: record.scene,
    source: 'manual',
    occurredOn: new Date(`${record.occurredOn}T00:00:00.000Z`),
    merchant: record.merchant,
    note: record.note,
    version: 1,
    createdAt: record.now,
    updatedAt: record.now,
  };
}

function presentInstallment(batchId: string, plan: InstallmentPlan, entries: LedgerEntryResult[]): InstallmentResult {
  const periodCount = entries.length;
  return {
    batchId, totalAmount: formatMinorAmount(plan.original.amountMinor), periodCount,
    entries: entries.map((entry, index) => ({
      ...entry, installment: { batchId, periodIndex: index + 1, periodCount },
    })),
  };
}

export function present(row: {
  id: string; amountMinor: bigint; direction: 'income' | 'expense'; categoryId: string | null;
  scene: string | null; source: string;
  occurredOn: Date; merchant: string | null; note: string | null; version: number; createdAt: Date; updatedAt: Date;
}): LedgerEntryResult {
  // 回执清理后的重建路径会绕过 replay()；这里统一拦截损坏的列值。
  // 这是确定性数据错误，不能映射成「可重试」的临时不可用。
  if (!validLedgerReceiptFields(row.scene, row.source)) {
    throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');
  }
  return {
    id: row.id,
    amount: formatMinorAmount(row.amountMinor),
    direction: row.direction,
    categoryId: row.categoryId,
    scene: row.scene as LedgerEntryResult['scene'],
    source: row.source as LedgerEntryResult['source'],
    occurredOn: row.occurredOn.toISOString().slice(0, 10),
    merchant: row.merchant,
    note: row.note,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function replay(value: Prisma.JsonValue | null): LedgerEntryResult | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  // Backfill BEFORE validation: v1 receipts were written before merchant/version/scene/source existed.
  // Validation below would otherwise reject undefined fields as neither null nor string.
  if (result['merchant'] === undefined) result['merchant'] = null;
  if (typeof result['version'] !== 'number') result['version'] = 1;
  if (result['scene'] === undefined) result['scene'] = null;
  if (result['source'] === undefined) result['source'] = 'manual';
  if (!validLedgerReceiptFields(result['scene'], result['source'])) return null;
  if (typeof result['id'] !== 'string' || typeof result['amount'] !== 'string' ||
    (result['direction'] !== 'income' && result['direction'] !== 'expense') ||
    (result['categoryId'] !== null && typeof result['categoryId'] !== 'string') ||
    (result['scene'] !== null && typeof result['scene'] !== 'string') ||
    typeof result['source'] !== 'string' ||
    typeof result['occurredOn'] !== 'string' ||
    (result['merchant'] !== null && typeof result['merchant'] !== 'string') ||
    (result['note'] !== null && typeof result['note'] !== 'string') ||
    typeof result['createdAt'] !== 'string' || typeof result['updatedAt'] !== 'string') return null;
  return result as unknown as LedgerEntryResult;
}

function replayDelete(value: Prisma.JsonValue | null): LedgerDeleteResult | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (typeof result['id'] !== 'string' || result['deleted'] !== true) return null;
  return result as unknown as LedgerDeleteResult;
}

export class PrismaLedgerTransaction implements LedgerTransaction {
  constructor(private readonly tx: Prisma.TransactionClient, private readonly sessions: SessionService) {}

  authorizeWrite(identity: Parameters<SessionService['authorizeWrite']>[1]): Promise<void> {
    return this.sessions.authorizeWrite(this.tx, identity);
  }

  private async lockRequest(request: ClaimCreateEntryRequest) {
    const requestId = id();
    const ownerToken = id();
    const leaseUntil = new Date(request.now.getTime() + 30_000);
    await this.tx.$executeRaw`INSERT INTO ledger_requests
      (id, user_id, operation, key_hash, fingerprint, owner_token, lease_until, created_at)
      VALUES (${requestId}, ${request.ownerId}, ${request.operation}, ${request.keyDigest},
        ${request.fingerprint}, ${ownerToken}, ${leaseUntil}, ${request.now})
      ON DUPLICATE KEY UPDATE key_hash = key_hash`;
    const where = { userId_operation_keyHash: {
      userId: request.ownerId, operation: request.operation, keyHash: request.keyDigest,
    } };
    const row = await this.tx.ledgerRequest.findUniqueOrThrow({ where });
    return { row, ownerToken, leaseUntil };
  }

  private async claimPending(
    row: Awaited<ReturnType<typeof this.lockRequest>>['row'], ownerToken: string, leaseUntil: Date, now: Date,
  ): Promise<Extract<IdempotencyClaim, { kind: 'owned' | 'in_progress' }>> {
    if (row.ownerToken === ownerToken) return { kind: 'owned', requestId: row.id, ownerToken };
    if (row.leaseUntil > now) return { kind: 'in_progress' };
    const takeover = await this.tx.ledgerRequest.updateMany({
      where: { id: row.id, state: 'pending', ownerToken: row.ownerToken, leaseUntil: row.leaseUntil },
      data: { ownerToken, leaseUntil },
    });
    return takeover.count === 1 ? { kind: 'owned', requestId: row.id, ownerToken } : { kind: 'in_progress' };
  }

  async claimCreateEntry(request: ClaimCreateEntryRequest): Promise<IdempotencyClaim> {
    const { row, ownerToken, leaseUntil } = await this.lockRequest(request);
    // §7.1.9: accept v1 fingerprint for existing records when gate just opened and merchant is null
    const fingerprintMatch = row.fingerprint === request.fingerprint ||
      (request.fingerprintFallback !== undefined && row.fingerprint === request.fingerprintFallback);
    if (!fingerprintMatch) return { kind: 'conflict' };
    if (row.state === 'succeeded') {
      // §9.3.8: same-payload key — entry was deleted → result unavailable
      if (row.tombstoneId) {
        const tombstone = await this.tx.ledgerTombstone.findUnique({ where: { id: row.tombstoneId } });
        return { kind: 'replay_delete', result: { id: tombstone?.originalEntryId ?? row.tombstoneId, deleted: true } };
      }
      const result = replay(row.result);
      if (result !== null) return { kind: 'replay', result };
      if (row.entryId) {
        await this.tx.$queryRaw`SELECT id FROM ledger_entries WHERE id = ${row.entryId}
          AND user_id = ${request.ownerId} FOR SHARE`;
        const entry = await this.tx.ledgerEntry.findFirst({
          where: { id: row.entryId, userId: request.ownerId },
        });
        const audits = entry ? await this.tx.ledgerAudit.findMany({
          where: { entryId: entry.id, userId: request.ownerId, operation: 'create', source: 'manual' },
          orderBy: { createdAt: 'asc' },
        }) : [];
        const singleAudit = audits.length === 1 ? audits[0] : undefined;
        if (entry && singleAudit && entry.version === 1 &&
          entry.updatedAt.getTime() === entry.createdAt.getTime() &&
          entry.createdAt.getTime() === row.createdAt.getTime() &&
          singleAudit.createdAt.getTime() === row.createdAt.getTime()) {
          const original = present(entry);
          const reconstructed = { amountMinor: entry.amountMinor, direction: entry.direction,
            categoryId: entry.categoryId, occurredOn: original.occurredOn,
            merchant: entry.merchant, note: entry.note,
            scene: entry.scene as LedgerEntryResult['scene'] };
          // §7.2.8: check both v1 and v2 fingerprints — gate may have been toggled since creation
          const manualV1 = fingerprintCreateEntry(reconstructed) === row.fingerprint;
          const manualV2 = fingerprintCreateEntryV2(reconstructed, 'manual') === row.fingerprint;
          const quickDate = original.occurredOn === businessDateAt(entry.createdAt);
          const quickV1 = fingerprintCreateEntry(reconstructed, 'quick') === row.fingerprint && quickDate;
          const quickV2 = fingerprintCreateEntryV2(reconstructed, 'quick') === row.fingerprint && quickDate;
          if (manualV1 || manualV2 || quickV1 || quickV2) {
            return { kind: 'replay', result: original };
          }
        }
      }
      return { kind: 'result_unavailable' };
    }
    return this.claimPending(row, ownerToken, leaseUntil, request.now);
  }

  async writeInstallment(identity: Identity, input: InstallmentWrite): Promise<InstallmentResult> {
    await this.authorizeWrite(identity);
    const { userId } = identity;
    const { now } = input;
    const claim = await this.lockRequest({ ...input, ownerId: userId, operation: INSTALLMENT_OPERATION });
    let plan = input.plan;
    if (claim.row.fingerprint !== input.fingerprint) {
      plan = legacyInstallmentPlan(input.plan);
      if (claim.row.fingerprint !== fingerprintInstallment(plan)) throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
    }
    if (claim.row.state === 'succeeded') return this.replayInstallment(userId, claim.row.id, plan);
    const owner = await this.claimPending(claim.row, claim.ownerToken, claim.leaseUntil, now);
    if (owner.kind === 'in_progress') throw new LedgerProblem('REQUEST_IN_PROGRESS');
    if (plan.original.categoryId !== null &&
      !await this.assertCategoryAvailable(userId, plan.original.categoryId, 'expense')) {
      throw new LedgerProblem('CATEGORY_UNAVAILABLE');
    }

    const batchId = id();
    const periodCount = plan.periods.length;
    const data = plan.periods.map(period => entryData({ ...period, id: id(), ownerId: userId, now }));
    await this.tx.ledgerInstallmentBatch.create({ data: {
      id: batchId, userId, requestId: owner.requestId, periodCount,
      algorithmVersion: plan.algorithmVersion, createdAt: now,
    } });
    await this.tx.ledgerEntry.createMany({ data });
    await this.tx.ledgerInstallmentPeriod.createMany({ data: data.map((entry, index) => ({
      batchId, userId, periodIndex: index + 1, periodCount, originalEntryId: entry.id,
    })) });
    await this.tx.ledgerAudit.createMany({ data: data.map(entry => ({
      id: id(), entryId: entry.id, userId, operation: 'create', source: 'installment', createdAt: now,
    })) });
    const completed = await this.tx.ledgerRequest.updateMany({
      where: { id: owner.requestId, userId, state: 'pending', ownerToken: owner.ownerToken },
      data: { state: 'succeeded' },
    });
    if (completed.count !== 1) throw new LedgerProblem('REQUEST_IN_PROGRESS');
    await recordActivity(this.tx, userId, batchId, 'ledger');
    return presentInstallment(batchId, plan, data.map(present));
  }

  private async replayInstallment(userId: string, requestId: string, plan: InstallmentPlan): Promise<InstallmentResult> {
    // authorizeWrite holds the same user lock as edit/delete throughout reconstruction.
    const batch = await this.tx.ledgerInstallmentBatch.findUnique({
      where: { requestId }, include: { periods: { orderBy: { periodIndex: 'asc' } } },
    });
    const unavailable = () => new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');
    if (!batch || batch.userId !== userId || batch.periodCount !== plan.periods.length ||
      batch.algorithmVersion !== plan.algorithmVersion || batch.periods.length !== batch.periodCount) {
      throw unavailable();
    }
    const rows = await this.tx.ledgerEntry.findMany({
      where: { userId, id: { in: batch.periods.map(period => period.originalEntryId) } },
      include: { audits: {
        where: { userId, operation: 'create', source: 'installment' }, select: { createdAt: true },
      } },
    });
    const byId = new Map(rows.map(row => [row.id, row]));
    const originalTime = batch.createdAt.getTime();
    const entries = batch.periods.map((period, index) => {
      const row = byId.get(period.originalEntryId);
      const expected = plan.periods[index];
      if (!row || !expected || period.userId !== userId || period.periodIndex !== index + 1 ||
        period.periodCount !== batch.periodCount || row.version !== 1 || row.createdAt.getTime() !== originalTime ||
        row.updatedAt.getTime() !== originalTime || row.audits.length !== 1 ||
        row.audits[0]?.createdAt.getTime() !== originalTime || row.amountMinor !== expected.amountMinor ||
        row.occurredOn.toISOString().slice(0, 10) !== expected.occurredOn || row.direction !== 'expense' ||
        row.categoryId !== expected.categoryId || row.merchant !== null || row.note !== expected.note ||
        row.scene !== null || row.source !== 'manual') {
        throw unavailable();
      }
      return present(row);
    });
    return presentInstallment(batch.id, plan, entries);
  }

  async claimEditEntry(request: ClaimEditDeleteRequest): Promise<IdempotencyClaim> {
    const requestId = id();
    const ownerToken = id();
    const leaseUntil = new Date(request.now.getTime() + 30_000);
    await this.tx.$executeRaw`INSERT INTO ledger_requests
      (id, user_id, operation, key_hash, fingerprint, owner_token, lease_until, created_at)
      VALUES (${requestId}, ${request.ownerId}, ${EDIT_ENTRY_OPERATION}, ${request.keyDigest},
        ${request.fingerprint}, ${ownerToken}, ${leaseUntil}, ${request.now})
      ON DUPLICATE KEY UPDATE key_hash = key_hash`;
    const where = { userId_operation_keyHash: {
      userId: request.ownerId, operation: EDIT_ENTRY_OPERATION, keyHash: request.keyDigest,
    } };
    const row = await this.tx.ledgerRequest.findUniqueOrThrow({ where });
    if (row.fingerprint !== request.fingerprint) return { kind: 'conflict' };
    if (row.state === 'succeeded') {
      if (row.tombstoneId) {
        const tombstone = await this.tx.ledgerTombstone.findUnique({ where: { id: row.tombstoneId } });
        return { kind: 'replay_delete', result: { id: tombstone?.originalEntryId ?? row.tombstoneId, deleted: true } };
      }
      const result = replay(row.result);
      if (result !== null) return { kind: 'replay', result };
      // §7.2.8: receipt was cleaned but resultVersion survives — reconstruct if the entry is
      // still at the exact version the edit produced (i.e. no subsequent edits occurred).
      if (row.resultVersion !== null && row.entryId) {
        const entry = await this.tx.ledgerEntry.findFirst({ where: { id: row.entryId, userId: request.ownerId } });
        if (entry && entry.version === row.resultVersion) return { kind: 'replay', result: present(entry) };
      }
      // No reconstruction possible (entry gone or further edited).
      return { kind: 'result_unavailable' };
    }
    if (row.ownerToken === ownerToken) return { kind: 'owned', requestId: row.id, ownerToken };
    if (row.leaseUntil > request.now) return { kind: 'in_progress' };
    const takeover = await this.tx.ledgerRequest.updateMany({
      where: { id: row.id, state: 'pending', ownerToken: row.ownerToken, leaseUntil: row.leaseUntil },
      data: { ownerToken, leaseUntil },
    });
    return takeover.count === 1 ? { kind: 'owned', requestId: row.id, ownerToken } : { kind: 'in_progress' };
  }

  async claimDeleteEntry(request: ClaimEditDeleteRequest): Promise<IdempotencyClaim> {
    const requestId = id();
    const ownerToken = id();
    const leaseUntil = new Date(request.now.getTime() + 30_000);
    await this.tx.$executeRaw`INSERT INTO ledger_requests
      (id, user_id, operation, key_hash, fingerprint, owner_token, lease_until, created_at)
      VALUES (${requestId}, ${request.ownerId}, ${DELETE_ENTRY_OPERATION}, ${request.keyDigest},
        ${request.fingerprint}, ${ownerToken}, ${leaseUntil}, ${request.now})
      ON DUPLICATE KEY UPDATE key_hash = key_hash`;
    const where = { userId_operation_keyHash: {
      userId: request.ownerId, operation: DELETE_ENTRY_OPERATION, keyHash: request.keyDigest,
    } };
    const row = await this.tx.ledgerRequest.findUniqueOrThrow({ where });
    if (row.fingerprint !== request.fingerprint) return { kind: 'conflict' };
    if (row.state === 'succeeded') {
      const result = replayDelete(row.result);
      if (result !== null) return { kind: 'replay_delete', result };
      if (row.tombstoneId) {
        const tombstone = await this.tx.ledgerTombstone.findUnique({ where: { id: row.tombstoneId } });
        return { kind: 'replay_delete', result: { id: tombstone?.originalEntryId ?? row.tombstoneId, deleted: true } };
      }
      return { kind: 'result_unavailable' };
    }
    if (row.ownerToken === ownerToken) return { kind: 'owned', requestId: row.id, ownerToken };
    if (row.leaseUntil > request.now) return { kind: 'in_progress' };
    const takeover = await this.tx.ledgerRequest.updateMany({
      where: { id: row.id, state: 'pending', ownerToken: row.ownerToken, leaseUntil: row.leaseUntil },
      data: { ownerToken, leaseUntil },
    });
    return takeover.count === 1 ? { kind: 'owned', requestId: row.id, ownerToken } : { kind: 'in_progress' };
  }

  async assertCategoryAvailable(ownerId: string, categoryId: string, direction: 'income' | 'expense'): Promise<boolean> {
    const rows = await this.tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM categories
      WHERE id = ${categoryId} AND user_id = ${ownerId} AND direction = ${direction}
      FOR SHARE`;
    if (rows.length === 1) return true;
    const category = await this.tx.category.findUnique({ where: { id: categoryId } });
    const reason = !category ? 'missing' : category.userId !== ownerId ? 'owner_mismatch' : 'direction_mismatch';
    new Logger(PrismaLedgerStore.name).warn(`分类校验拒绝（reason=${reason}）`);
    return false;
  }

  async createEntry(record: CreateLedgerEntryRecord): Promise<LedgerEntryResult> {
    const row = await this.tx.ledgerEntry.create({ data: entryData(record) });
    await recordActivity(this.tx, record.ownerId, row.id, 'ledger');
    return present(row);
  }

  async editEntry(params: { ownerId: string; entry: NormalizedEditEntry; now: Date }): Promise<LedgerEntryResult> {
    const { ownerId, entry, now } = params;

    // 场景只对支出账目有效。按「本次提交后的最终方向」判定：DTO 只能拒绝显式
    // direction=income 的场景写入，这里补上原账目为收入、以及把支出改成收入时
    // 旧场景残留下来的两种情况。
    let clearScene = false;
    if (entry.direction !== undefined || entry.scene !== undefined) {
      const current = await this.tx.ledgerEntry.findFirst({
        where: { id: entry.entryId, userId: ownerId }, select: { direction: true },
      });
      if (!current) throw new LedgerProblem('NOT_FOUND');
      const finalDirection = entry.direction ?? current.direction;
      if (finalDirection === 'income' && entry.scene !== undefined && entry.scene !== null) {
        throw new LedgerProblem('INVALID_SCENE');
      }
      clearScene = finalDirection === 'income';
    }

    // Build only the fields that were submitted (undefined = keep current value)
    type PrismaUpdateData = Parameters<typeof this.tx.ledgerEntry.updateMany>[0]['data'];
    const data: PrismaUpdateData = { updatedAt: now, version: { increment: 1 } };
    if (entry.amount !== undefined) data.amountMinor = entry.amount;
    if (entry.direction !== undefined) data.direction = entry.direction;
    if (entry.categoryId !== undefined) data.categoryId = entry.categoryId;
    if (entry.occurredOn !== undefined) data.occurredOn = new Date(`${entry.occurredOn}T00:00:00.000Z`);
    if (entry.merchant !== undefined) data.merchant = entry.merchant;
    if (entry.note !== undefined) data.note = entry.note;
    if (entry.scene !== undefined) data.scene = entry.scene;
    if (clearScene) data.scene = null;
    // source 由服务端在写入时决定，编辑与删除都不改写；导入来源身份保持不变。

    // OCC: match entry_id + user_id + version — zero rows means conflict or not-found
    const updated = await this.tx.ledgerEntry.updateMany({
      where: { id: entry.entryId, userId: ownerId, version: entry.clientVersion },
      data,
    });

    if (updated.count === 0) {
      const exists = await this.tx.ledgerEntry.findFirst({ where: { id: entry.entryId, userId: ownerId } });
      if (!exists) throw new LedgerProblem('NOT_FOUND');
      throw new LedgerProblem('LEDGER_VERSION_CONFLICT');
    }

    const row = await this.tx.ledgerEntry.findFirstOrThrow({ where: { id: entry.entryId, userId: ownerId } });
    return present(row);
  }

  async deleteEntry(ownerId: string, entry: NormalizedEditEntry, now: Date): Promise<LedgerDeleteRecord> {
    // Acquire an exclusive row-lock before any tombstone work to prevent concurrent deletes from
    // both creating orphaned tombstones before the OCC gate fires.
    const locked = await this.tx.$queryRaw<Array<{ id: string; version: number }>>`
      SELECT id, version FROM ledger_entries
      WHERE id = ${entry.entryId} AND user_id = ${ownerId}
      FOR UPDATE`;
    if (locked.length === 0) throw new LedgerProblem('NOT_FOUND');
    if (locked[0]!.version !== entry.clientVersion) throw new LedgerProblem('LEDGER_VERSION_CONFLICT');

    // Keep source evidence for the chain. Import duplicate detection checks whether its entry is still active.
    // Remove complete batch receipts and any retained staged rows in the same transaction as the entry.
    const evidence = await this.tx.importSourceEvidence.findUnique({ where: { entryId: entry.entryId },
      select: { userId: true, batchId: true } });
    if (evidence && evidence.userId !== ownerId) throw new Error('导入来源归属不一致');
    if (evidence) {
      await this.tx.$queryRaw`SELECT id FROM import_batches WHERE id = ${evidence.batchId} AND user_id = ${ownerId} FOR UPDATE`;
      await this.tx.importRow.deleteMany({ where: { batchId: evidence.batchId, userId: ownerId } });
      await this.tx.importOperation.updateMany({ where: { batchId: evidence.batchId, userId: ownerId },
        data: { receipt: Prisma.DbNull, receiptExpiresAt: null } });
    }
    const tombstoneId = id();

    // Create tombstone — original_entry_id preserves stable identity for traceability (§2.13/§8.1.9)
    await this.tx.$executeRaw`INSERT INTO ledger_tombstones (id, user_id, original_entry_id, deleted_at)
      VALUES (${tombstoneId}, ${ownerId}, ${entry.entryId}, ${now})`;

    // Transfer all audits from this entry to the tombstone
    await this.tx.$executeRaw`UPDATE ledger_audits
      SET tombstone_id = ${tombstoneId}, entry_id = NULL
      WHERE entry_id = ${entry.entryId} AND user_id = ${ownerId}`;

    // Transfer create/edit dedup records to point to tombstone (preserves §7.2.7 traceability)
    await this.tx.$executeRaw`UPDATE ledger_requests
      SET tombstone_id = ${tombstoneId}, entry_id = NULL
      WHERE entry_id = ${entry.entryId} AND user_id = ${ownerId}
        AND operation IN ('create_ledger_entry', 'edit_ledger_entry')`;

    // Clear complete receipts for this entry immediately (§9.3.7)
    await this.tx.$executeRaw`UPDATE ledger_requests
      SET result = NULL
      WHERE tombstone_id = ${tombstoneId}`;

    // Hard delete the active entry (cascade will NOT apply due to RESTRICT FK — we cleared FKs above)
    const deleted = await this.tx.$executeRaw`
      DELETE FROM ledger_entries
      WHERE id = ${entry.entryId} AND user_id = ${ownerId} AND version = ${entry.clientVersion}`;

    if (deleted === 0) {
      // Should not happen (we checked version above inside same tx), but handle defensively
      const stillExists = await this.tx.ledgerEntry.findFirst({ where: { id: entry.entryId, userId: ownerId } });
      if (!stillExists) throw new LedgerProblem('NOT_FOUND');
      throw new LedgerProblem('LEDGER_VERSION_CONFLICT');
    }

    // Write delete audit linked to tombstone
    await this.tx.$executeRaw`INSERT INTO ledger_audits (id, tombstone_id, user_id, operation, source, created_at)
      VALUES (${id()}, ${tombstoneId}, ${ownerId}, 'delete', 'manual', ${now})`;

    return { id: entry.entryId, tombstoneId, deleted: true };
  }

  async appendCreateAudit(ownerId: string, entryId: string, now: Date): Promise<void> {
    await this.tx.ledgerAudit.create({ data: {
      id: id(), entryId, userId: ownerId, operation: 'create', source: 'manual', createdAt: now,
    } });
  }

  async appendEditAudit(ownerId: string, entryId: string, now: Date): Promise<void> {
    await this.tx.ledgerAudit.create({ data: {
      id: id(), entryId, userId: ownerId, operation: 'edit', source: 'manual', createdAt: now,
    } });
  }

  async completeCreateEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void> {
    const updated = await this.tx.ledgerRequest.updateMany({
      where: { id: requestId, state: 'pending', ownerToken },
      data: { state: 'succeeded', entryId, result: result as unknown as Prisma.InputJsonObject },
    });
    if (updated.count !== 1) throw new LedgerProblem('REQUEST_IN_PROGRESS');
  }

  async completeEditEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void> {
    const updated = await this.tx.ledgerRequest.updateMany({
      where: { id: requestId, state: 'pending', ownerToken },
      // resultVersion persists through receipt cleanup for §7.2.8 reconstruction.
      data: { state: 'succeeded', entryId, resultVersion: result.version, result: result as unknown as Prisma.InputJsonObject },
    });
    if (updated.count !== 1) throw new LedgerProblem('REQUEST_IN_PROGRESS');
  }

  async completeDeleteEntry(requestId: string, ownerToken: string, record: LedgerDeleteRecord): Promise<void> {
    // Store tombstoneId in FK column; result carries original entryId for client replay (§8.1.9).
    const { tombstoneId, ...clientResult } = record;
    const updated = await this.tx.ledgerRequest.updateMany({
      where: { id: requestId, state: 'pending', ownerToken },
      data: { state: 'succeeded', tombstoneId, result: clientResult as unknown as Prisma.InputJsonObject },
    });
    if (updated.count !== 1) throw new LedgerProblem('REQUEST_IN_PROGRESS');
  }
}

@Injectable()
export class PrismaLedgerStore extends LedgerStore {
  private readonly logger = new Logger(PrismaLedgerStore.name);
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) { super(); }

  async transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T> {
    return this.runTransaction(work);
  }

  /**
   * 复用调用方已开启的 Prisma 事务：转换计划支出时账目、回执、审计与计划终态
   * 必须同一次提交。异常映射与自开事务一致，避免两条路径给出不同的错误码。
   */
  override transactionOn<T>(scope: LedgerTransactionScope, work: (tx: LedgerTransaction) => Promise<T>): Promise<T> {
    return this.runIn(scope as Prisma.TransactionClient, work, true);
  }

  createInstallment(identity: Identity, input: InstallmentWrite): Promise<InstallmentResult> {
    return this.runTransaction(tx => tx.writeInstallment(identity, input));
  }

  private async runTransaction<T>(work: (tx: PrismaLedgerTransaction) => Promise<T>): Promise<T> {
    let callbackCompleted = false;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const result = await work(new PrismaLedgerTransaction(tx, this.sessions));
          callbackCompleted = true;
          return result;
        },
        { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 },
      );
    } catch (error) {
      this.rethrow(error, callbackCompleted ? 'unknown' : 'aborted');
    }
  }

  private async runIn<T>(tx: Prisma.TransactionClient, work: (tx: LedgerTransaction) => Promise<T>,
    external: boolean): Promise<T> {
    try {
      return await work(new PrismaLedgerTransaction(tx, this.sessions));
    } catch (error) {
      // 外部事务由调用方提交/回滚：这里的失败一定整体回滚，不存在「结果未知」。
      this.rethrow(error, external ? 'caller' : 'unknown');
    }
  }

  private rethrow(error: unknown, outcome: 'aborted' | 'unknown' | 'caller'): never {
    if (error instanceof HttpException) throw error;
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (code === 'P2003') throw new LedgerProblem('CATEGORY_UNAVAILABLE');
    this.logger.warn(`记账事务结果未确认（code=${typeof code === 'string' && /^P\d{4}$/.test(code) ? code : 'UNKNOWN'}），客户端应使用原幂等键重试`);
    if (outcome === 'unknown') throw new LedgerProblem('LEDGER_RESULT_UNKNOWN');
    throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');
  }
}
