import { plainToInstance } from 'class-transformer';
import { CreateEntryDto } from '../../src/ledger/create-entry.dto.js';
import { LedgerProblem } from '../../src/ledger/ledger-problem.js';
import type {
  ClaimCreateEntryRequest,
  ClaimEditDeleteRequest,
  CreateLedgerEntryRecord,
  IdempotencyClaim,
  LedgerDeleteRecord,
  LedgerEntryResult,
  LedgerTransaction,
} from '../../src/ledger/ledger-store.js';
import { LedgerStore } from '../../src/ledger/ledger-store.js';
import { LedgerService } from '../../src/ledger/ledger.service.js';
import type { NormalizedEditEntry } from '../../src/ledger/edit-entry.dto.js';

const now = new Date('2026-11-03T12:00:00.000Z');
const result: LedgerEntryResult = {
  id: 'entry-1', amount: '12.30', direction: 'expense', categoryId: 'a'.repeat(32),
  scene: null, source: 'manual',
  occurredOn: '2026-11-03', merchant: null, note: '午餐', version: 1,
  createdAt: now.toISOString(), updatedAt: now.toISOString(),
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
  async claimEditEntry(_request: ClaimEditDeleteRequest): Promise<IdempotencyClaim> {
    this.calls.push('claim-edit'); return this.claim;
  }
  async claimDeleteEntry(_request: ClaimEditDeleteRequest): Promise<IdempotencyClaim> {
    this.calls.push('claim-delete'); return this.claim;
  }
  async assertCategoryAvailable(): Promise<boolean> {
    this.calls.push('category'); return this.categoryAvailable;
  }
  async createEntry(record: CreateLedgerEntryRecord): Promise<LedgerEntryResult> {
    this.calls.push('create'); this.record = record;
    if (this.failAt === 'create') throw new Error('injected create failure');
    return result;
  }
  async editEntry(_params: { ownerId: string; entry: NormalizedEditEntry; now: Date }): Promise<LedgerEntryResult> {
    this.calls.push('edit'); return result;
  }
  async deleteEntry(_ownerId: string, _entry: NormalizedEditEntry, _now: Date): Promise<LedgerDeleteRecord> {
    this.calls.push('delete-entry'); return { id: 'entry-1', deleted: true, tombstoneId: 'tomb-1'.padEnd(32, '0') };
  }
  async appendCreateAudit(): Promise<void> {
    this.calls.push('audit');
    if (this.failAt === 'audit') throw new Error('injected audit failure');
  }
  async appendEditAudit(): Promise<void> { this.calls.push('audit-edit'); }
  async completeCreateEntry(): Promise<void> {
    this.calls.push('complete');
    if (this.failAt === 'complete') throw new Error('injected complete failure');
  }
  async completeEditEntry(): Promise<void> { this.calls.push('complete-edit'); }
  async completeDeleteEntry(): Promise<void> { this.calls.push('complete-delete'); }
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

const capabilityEnabled = { mutationsEnabled: true };
const capabilityDisabled = { mutationsEnabled: false };

function service(store = new StoreProbe(), clock: () => Date = () => now, mutationsEnabled = false) {
  const capability = mutationsEnabled ? capabilityEnabled : capabilityDisabled;
  return { store, service: new LedgerService(store, { now: clock, id: () => 'entry-1' }, capability) };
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

  it('最小输入创建当天未分类账目，不要求分类、商户或备注', async () => {
    const instant = new Date('2026-11-03T16:00:00.000Z');
    const setup = service(new StoreProbe(), () => instant);
    const quick = plainToInstance(CreateEntryDto, { amount: '0.01', direction: 'income' });
    await setup.service.create(identity, 'q'.repeat(32), quick);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim', 'create', 'audit', 'complete']);
    expect(setup.store.tx.record).toEqual(expect.objectContaining({
      amountMinor: 1n,
      direction: 'income',
      categoryId: null,
      occurredOn: '2026-11-04',
      note: null,
      now: instant,
    }));
  });

  it('跨午夜以同键重放快速请求时返回首次结果且不再次写入', async () => {
    let instant = new Date('2026-11-03T15:59:59.999Z');
    const setup = service(new StoreProbe(), () => instant);
    const quick = plainToInstance(CreateEntryDto, { amount: '12.30', direction: 'expense' });
    await setup.service.create(identity, 'q'.repeat(32), quick);
    const firstFingerprint = setup.store.tx.claimed?.fingerprint;
    expect(setup.store.tx.record?.occurredOn).toBe('2026-11-03');

    setup.store.tx.calls.length = 0;
    setup.store.tx.claim = { kind: 'replay', result: { ...result, categoryId: null, merchant: null, note: null } };
    instant = new Date('2026-11-03T16:00:00.000Z');
    await expect(setup.service.create(identity, 'q'.repeat(32), quick))
      .resolves.toEqual({ ...result, categoryId: null, merchant: null, note: null });
    expect(setup.store.tx.claimed?.fingerprint).toBe(firstFingerprint);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim']);
  });

  it('快速请求显式提交非法分类时拒绝而不是降级为未分类', async () => {
    const setup = service(); setup.store.tx.categoryAvailable = false;
    const quick = plainToInstance(CreateEntryDto, {
      amount: '12.30', direction: 'expense', categoryId: 'b'.repeat(32),
    });
    await expect(setup.service.create(identity, 'q'.repeat(32), quick)).rejects.toMatchObject<Partial<LedgerProblem>>({
      code: 'CATEGORY_UNAVAILABLE',
    });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim', 'category']);
    expect(setup.store.rolledBack).toBe(true);
  });

  it('已完成请求直接重放原结果，不再校验分类或写入', async () => {
    const setup = service(); setup.store.tx.claim = { kind: 'replay', result };
    await expect(setup.service.create(identity, 'k'.repeat(32), body)).resolves.toEqual(result);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim']);
  });

  it('创建键对应条目已被删除时返回 IDEMPOTENCY_RESULT_UNAVAILABLE（§9.3.8）', async () => {
    const setup = service();
    setup.store.tx.claim = { kind: 'replay_delete', result: { id: 'entry-1', deleted: true } };
    await expect(setup.service.create(identity, 'k'.repeat(32), body))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'IDEMPOTENCY_RESULT_UNAVAILABLE' });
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
  it('门禁关闭时携带 scene 的创建请求返回 503，不打开事务也不占用幂等键', async () => {
    const setup = service();
    const withScene = plainToInstance(CreateEntryDto, { ...body, scene: 'takeout' });
    await expect(setup.service.create(identity, 'k'.repeat(32), withScene))
      .rejects.toMatchObject({ code: 'LEDGER_TEMPORARILY_UNAVAILABLE' });
    expect(setup.store.tx.calls).toEqual([]);
    expect(setup.store.committed).toBe(false);
  });
});

const editPayload: NormalizedEditEntry = {
  entryId: 'entry-1', clientVersion: 1, amount: 1230n, direction: 'expense',
  categoryId: undefined, occurredOn: undefined, merchant: undefined, note: undefined,
  scene: undefined,
};

describe('编辑记录服务编排', () => {
  it('功能关闭时拒绝，不打开事务', async () => {
    const setup = service();
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), editPayload))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'LEDGER_TEMPORARILY_UNAVAILABLE' });
    expect(setup.store.tx.calls).toEqual([]);
    expect(setup.store.committed).toBe(false);
  });

  it('功能开启时完成完整写流程', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), editPayload)).resolves.toEqual(result);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-edit', 'edit', 'audit-edit', 'complete-edit']);
    expect(setup.store.committed).toBe(true);
  });

  it('replay 时直接返回原结果，不再写入', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind: 'replay', result };
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), editPayload)).resolves.toEqual(result);
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-edit']);
  });

  it('replay_delete 时返回 IDEMPOTENCY_RESULT_UNAVAILABLE（原条目已删除）', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind: 'replay_delete', result: { id: 'entry-1', deleted: true } };
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), editPayload))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'IDEMPOTENCY_RESULT_UNAVAILABLE' });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-edit']);
  });

  it.each([
    ['conflict', 'IDEMPOTENCY_CONFLICT'],
    ['in_progress', 'REQUEST_IN_PROGRESS'],
    ['result_unavailable', 'IDEMPOTENCY_RESULT_UNAVAILABLE'],
  ] as const)('幂等状态 %s 返回稳定问题码', async (kind, code) => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind };
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), editPayload))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-edit']);
    expect(setup.store.rolledBack).toBe(true);
  });

  it('同时提交 categoryId 和 direction 时执行分类可用性验证', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.categoryAvailable = false;
    const withCategory: NormalizedEditEntry = {
      ...editPayload, categoryId: 'a'.repeat(32), direction: 'expense',
    };
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), withCategory))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'CATEGORY_UNAVAILABLE' });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-edit', 'category']);
  });

  it('只提交 categoryId 未提交 direction 时跳过分类验证', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.categoryAvailable = false;
    const categoryOnly: NormalizedEditEntry = {
      ...editPayload, categoryId: 'a'.repeat(32), direction: undefined,
    };
    await expect(setup.service.edit(identity, 'entry-1', 'k'.repeat(32), categoryOnly)).resolves.toEqual(result);
    expect(setup.store.tx.calls).not.toContain('category');
  });
});

describe('删除记录服务编排', () => {
  it('功能关闭时拒绝，不打开事务', async () => {
    const setup = service();
    await expect(setup.service.delete(identity, 'entry-1', 'k'.repeat(32), 1))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'LEDGER_TEMPORARILY_UNAVAILABLE' });
    expect(setup.store.tx.calls).toEqual([]);
    expect(setup.store.committed).toBe(false);
  });

  it('功能开启时完成完整删除流程（无分类验证步骤）', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    const r = await setup.service.delete(identity, 'entry-1', 'k'.repeat(32), 1);
    expect(r).toEqual({ id: 'entry-1', deleted: true });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-delete', 'delete-entry', 'complete-delete']);
    expect(setup.store.committed).toBe(true);
  });

  it('replay_delete 时直接返回原删除结果，不再写入', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind: 'replay_delete', result: { id: 'entry-1', deleted: true } };
    const r = await setup.service.delete(identity, 'entry-1', 'k'.repeat(32), 1);
    expect(r).toEqual({ id: 'entry-1', deleted: true });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-delete']);
  });

  it('replay（创建键）时拒绝 IDEMPOTENCY_CONFLICT', async () => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind: 'replay', result };
    await expect(setup.service.delete(identity, 'entry-1', 'k'.repeat(32), 1))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-delete']);
  });

  it.each([
    ['conflict', 'IDEMPOTENCY_CONFLICT'],
    ['in_progress', 'REQUEST_IN_PROGRESS'],
    ['result_unavailable', 'IDEMPOTENCY_RESULT_UNAVAILABLE'],
  ] as const)('幂等状态 %s 返回稳定问题码', async (kind, code) => {
    const setup = service(new StoreProbe(), () => now, true);
    setup.store.tx.claim = { kind };
    await expect(setup.service.delete(identity, 'entry-1', 'k'.repeat(32), 1))
      .rejects.toMatchObject<Partial<LedgerProblem>>({ code });
    expect(setup.store.tx.calls).toEqual(['authorize', 'claim-delete']);
    expect(setup.store.rolledBack).toBe(true);
  });
});
