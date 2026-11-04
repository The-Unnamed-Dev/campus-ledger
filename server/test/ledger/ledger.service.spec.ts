import { plainToInstance } from 'class-transformer';
import { CreateEntryDto } from '../../src/ledger/create-entry.dto.js';
import { LedgerProblem } from '../../src/ledger/ledger-problem.js';
import type {
  ClaimCreateEntryRequest,
  CreateLedgerEntryRecord,
  IdempotencyClaim,
  LedgerEntryResult,
  LedgerTransaction,
} from '../../src/ledger/ledger-store.js';
import { LedgerStore } from '../../src/ledger/ledger-store.js';
import { LedgerService } from '../../src/ledger/ledger.service.js';

const now = new Date('2026-11-03T12:00:00.000Z');
const result: LedgerEntryResult = {
  id: 'entry-1', amount: '12.30', direction: 'expense', categoryId: 'a'.repeat(32),
  occurredOn: '2026-11-03', note: '午餐', createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const body = plainToInstance(CreateEntryDto, {
  amount: '12.30', direction: 'expense', categoryId: 'a'.repeat(32), occurredOn: '2026-11-03', note: '午餐',
});

class TransactionProbe implements LedgerTransaction {
  readonly calls: string[] = [];
  claim: IdempotencyClaim = { kind: 'owned', requestId: 'request-1', ownerToken: 'owner-1' };
  categoryAvailable = true;
  failAt?: 'create' | 'audit' | 'complete';
  claimed?: ClaimCreateEntryRequest;
  record?: CreateLedgerEntryRecord;

  async authorizeWrite(): Promise<void> { this.calls.push('authorize'); }

  async claimCreateEntry(request: ClaimCreateEntryRequest): Promise<IdempotencyClaim> {
    this.calls.push('claim'); this.claimed = request; return this.claim;
  }
  async assertCategoryAvailable(): Promise<boolean> {
    this.calls.push('category'); return this.categoryAvailable;
  }
  async createEntry(record: CreateLedgerEntryRecord): Promise<LedgerEntryResult> {
    this.calls.push('create'); this.record = record;
    if (this.failAt === 'create') throw new Error('injected create failure');
    return result;
  }
  async appendCreateAudit(): Promise<void> {
    this.calls.push('audit');
    if (this.failAt === 'audit') throw new Error('injected audit failure');
  }
  async completeCreateEntry(): Promise<void> {
    this.calls.push('complete');
    if (this.failAt === 'complete') throw new Error('injected complete failure');
  }
}

class StoreProbe extends LedgerStore {
  committed = false;
  rolledBack = false;
  constructor(readonly tx = new TransactionProbe()) { super(); }
  async transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T> {
    try {
      const value = await work(this.tx);
      this.committed = true;
      return value;
    } catch (error) {
      this.rolledBack = true;
      throw error;
    }
  }
}

function service(store = new StoreProbe()) {
  return { store, service: new LedgerService(store, { now: () => now, id: () => 'entry-1' }) };
}

const identity = { userId: 'user-1', sessionId: 'session-1' };

describe('记账写事务编排', () => {
  it('在同一事务内完成幂等认领、分类校验、账目、追溯和结果', async () => {
    const setup = service();
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).resolves.toEqual(result);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim', 'category', 'create', 'audit', 'complete']);
    expect(setup.store.committed).toBe(true);
    expect(setup.store.tx.claimed).toEqual(expect.objectContaining({ ownerId: 'user-1', operation: 'create_ledger_entry' }));
    expect(setup.store.tx.claimed?.keyDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(setup.store.tx.claimed?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(setup.store.tx.record).toEqual(expect.objectContaining({
      id: 'entry-1', ownerId: 'user-1', amountMinor: 1230n, now,
    }));
  });

  it('未分类账目不执行伪分类查询', async () => {
    const setup = service();
    const uncategorized = plainToInstance(CreateEntryDto, { ...body, categoryId: null });
    await setup.service.create(identity, 'k'.repeat(32), uncategorized);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim', 'create', 'audit', 'complete']);
  });

  it('已完成请求直接重放原结果，不再校验分类或写入', async () => {
    const setup = service(); setup.store.tx.claim = { kind: 'replay', result };
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).resolves.toEqual(result);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim']);
  });

  it.each([
    ['conflict', 'IDEMPOTENCY_CONFLICT'],
    ['in_progress', 'REQUEST_IN_PROGRESS'],
    ['result_unavailable', 'IDEMPOTENCY_RESULT_UNAVAILABLE'],
  ] as const)('幂等状态 %s 返回稳定问题码', async (kind, code) => {
    const setup = service(); setup.store.tx.claim = { kind };
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).rejects.toMatchObject<Partial<LedgerProblem>>({ code });
    expect(setup.store.rolledBack).toBe(true);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim']);
  });

  it('分类不可用时不会自动改存为未分类', async () => {
    const setup = service(); setup.store.tx.categoryAvailable = false;
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).rejects.toMatchObject<Partial<LedgerProblem>>({
      code: 'CATEGORY_UNAVAILABLE',
    });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim', 'category']);
    expect(setup.store.rolledBack).toBe(true);
  });

  it.each(['create', 'audit', 'complete'] as const)('%s 失败时整个写事务回滚', async (failAt) => {
    const setup = service(); setup.store.tx.failAt = failAt;
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).rejects.toThrow(`injected ${failAt} failure`);
    expect(setup.store.committed).toBe(false);
    expect(setup.store.rolledBack).toBe(true);
  });
});
