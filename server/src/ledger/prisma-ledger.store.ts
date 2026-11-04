import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { SessionService } from '../auth/session.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { businessDateAt } from './business-date.js';
import { formatMinorAmount } from './money.js';
import { LedgerProblem } from './ledger-problem.js';
import type {
  ClaimCreateEntryRequest,
  CreateLedgerEntryRecord,
  IdempotencyClaim,
  LedgerEntryResult,
  LedgerTransaction,
} from './ledger-store.js';
import { LedgerStore } from './ledger-store.js';
import { fingerprintCreateEntry } from './ledger-idempotency.js';

const id = (): string => randomBytes(16).toString('hex');

function present(row: {
  id: string; amountMinor: bigint; direction: 'income' | 'expense'; categoryId: string | null;
  occurredOn: Date; note: string | null; createdAt: Date; updatedAt: Date;
}): LedgerEntryResult {
  return {
    id: row.id,
    amount: formatMinorAmount(row.amountMinor),
    direction: row.direction,
    categoryId: row.categoryId,
    occurredOn: row.occurredOn.toISOString().slice(0, 10),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function replay(value: Prisma.JsonValue | null): LedgerEntryResult | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (typeof result['id'] !== 'string' || typeof result['amount'] !== 'string' ||
    (result['direction'] !== 'income' && result['direction'] !== 'expense') ||
    (result['categoryId'] !== null && typeof result['categoryId'] !== 'string') ||
    typeof result['occurredOn'] !== 'string' ||
    (result['note'] !== null && typeof result['note'] !== 'string') ||
    typeof result['createdAt'] !== 'string' || typeof result['updatedAt'] !== 'string') return null;
  return result as unknown as LedgerEntryResult;
}

class PrismaLedgerTransaction implements LedgerTransaction {
  constructor(private readonly tx: Prisma.TransactionClient, private readonly sessions: SessionService) {}

  authorizeWrite(identity: Parameters<SessionService['authorizeWrite']>[1]): Promise<void> {
    return this.sessions.authorizeWrite(this.tx, identity);
  }

  async claimCreateEntry(request: ClaimCreateEntryRequest): Promise<IdempotencyClaim> {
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
    if (row.fingerprint !== request.fingerprint) return { kind: 'conflict' };
    if (row.state === 'succeeded') {
      const result = replay(row.result);
      if (result !== null) return { kind: 'replay', result };
      if (row.entryId) {
        await this.tx.$queryRaw`SELECT id FROM ledger_entries WHERE id = ${row.entryId}
          AND user_id = ${request.ownerId} FOR SHARE`;
        const entry = await this.tx.ledgerEntry.findFirst({
          where: { id: row.entryId, userId: request.ownerId },
        });
        const audit = entry ? await this.tx.ledgerAudit.findFirst({
          where: { entryId: entry.id, userId: request.ownerId, operation: 'create', source: 'manual' },
        }) : null;
        if (entry && audit && entry.version === 1 && entry.updatedAt.getTime() === entry.createdAt.getTime() &&
          entry.createdAt.getTime() === row.createdAt.getTime() && audit.createdAt.getTime() === row.createdAt.getTime()) {
          const original = present(entry);
          const reconstructed = { amountMinor: entry.amountMinor, direction: entry.direction,
            categoryId: entry.categoryId, occurredOn: original.occurredOn, note: entry.note };
          const manualMatches = fingerprintCreateEntry(reconstructed) === row.fingerprint;
          const quickMatches = fingerprintCreateEntry(reconstructed, 'quick') === row.fingerprint &&
            original.occurredOn === businessDateAt(entry.createdAt);
          if (manualMatches || quickMatches) {
            return { kind: 'replay', result: original };
          }
        }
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
    const row = await this.tx.ledgerEntry.create({ data: {
      id: record.id,
      userId: record.ownerId,
      amountMinor: record.amountMinor,
      direction: record.direction,
      categoryId: record.categoryId,
      occurredOn: new Date(`${record.occurredOn}T00:00:00.000Z`),
      note: record.note,
      createdAt: record.now,
      updatedAt: record.now,
    } });
    return present(row);
  }

  async appendCreateAudit(ownerId: string, entryId: string, now: Date): Promise<void> {
    await this.tx.ledgerAudit.create({ data: {
      id: id(), entryId, userId: ownerId, operation: 'create', source: 'manual', createdAt: now,
    } });
  }

  async completeCreateEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void> {
    const updated = await this.tx.ledgerRequest.updateMany({
      where: { id: requestId, state: 'pending', ownerToken },
      data: { state: 'succeeded', entryId, result: result as unknown as Prisma.InputJsonObject },
    });
    if (updated.count !== 1) throw new LedgerProblem('REQUEST_IN_PROGRESS');
  }
}

@Injectable()
export class PrismaLedgerStore extends LedgerStore {
  private readonly logger = new Logger(PrismaLedgerStore.name);
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) { super(); }

  async transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T> {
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
      if (error instanceof HttpException) throw error;
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (code === 'P2003') throw new LedgerProblem('CATEGORY_UNAVAILABLE');
      this.logger.warn(`记账事务结果未确认（code=${typeof code === 'string' && /^P\d{4}$/.test(code) ? code : 'UNKNOWN'}），客户端应使用原幂等键重试`);
      if (callbackCompleted) throw new LedgerProblem('LEDGER_RESULT_UNKNOWN');
      throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');
    }
  }
}
