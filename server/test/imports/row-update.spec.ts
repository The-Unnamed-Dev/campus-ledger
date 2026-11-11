import { HttpException } from '@nestjs/common';
import { Prisma } from '../../src/generated/prisma/client.js';
import { ImportPreviewService, type RowUpdate } from '../../src/imports/import-preview.service.js';
import { sourceKeyOf, type StagedPreview } from '../../src/imports/import-review.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { SessionService } from '../../src/auth/session.service.js';

const owner = { userId: 'u'.repeat(32), sessionId: 's' }, other = { userId: 'v'.repeat(32), sessionId: 't' };
const id = 'b'.repeat(32), key = 'k'.repeat(32), category = 'c'.repeat(32);
const source = (row: number) => ({ sheet: '账单', row });
const ready = (row: number): StagedPreview => ({ kind: 'ready', source: source(row), problems: [], sourceFields: null, sourceTime: null,
  normalized: { occurredAt: '2026-01-02T12:30:45+08:00', occurredOn: '2026-01-02', direction: 'expense', amountMinor: '1230',
    refundAmountMinor: null, transactionType: '商户消费', status: '支付成功', merchant: '商户', product: null, remark: null, note: null,
    paymentMethod: null, transactionId: `T-${row}`, merchantOrderId: null } });
const neutral = (row: number): StagedPreview => ({ ...ready(row), kind: 'needs_confirmation',
  normalized: { ...ready(row).normalized!, direction: null }, problems: [{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }] });

interface Row { batchId: string; userId: string; ordinal: number; data: StagedPreview; sourceKey: string | null; duplicate: string | null;
  duplicateOf: number | null; duplicateOverride: boolean; decision: string | null; corrections: unknown }

function fixture() {
  const batch = { id, userId: owner.userId, state: 'preview_ready', version: 1, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600000),
    summary: { total: 3, stagingVersion: 2, review: { include: 1, skip: 0, pendingInvalid: 0, pendingConfirmation: 1, pendingDuplicate: 1 } } as Record<string, unknown> };
  const row = (ordinal: number, data: StagedPreview, over: Partial<Row> = {}): Row => ({ batchId: id, userId: owner.userId, ordinal, data,
    sourceKey: sourceKeyOf(data.normalized!.transactionId), duplicate: null, duplicateOf: null, duplicateOverride: false, decision: null,
    corrections: null, ...over });
  const rows = [row(0, ready(2)), row(1, neutral(3)), row(2, ready(4), { duplicate: 'history' })];
  const operations: { userId: string; operation: string; keyHash: string; fingerprint: string; resultVersion: number }[] = [];
  const categories = [{ id: category, userId: owner.userId, direction: 'income' }];
  /** Runs between the row read and the batch write, to model time passing or a concurrent writer. */
  const hooks: { afterRowRead?: () => Promise<void> | void } = {};
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async ({ where: { userId_operation_keyHash: w } }: { where: { userId_operation_keyHash: { userId: string; operation: string; keyHash: string } } }) =>
        operations.find((o) => o.userId === w.userId && o.operation === w.operation && o.keyHash === w.keyHash) ?? null,
      create: async ({ data }: { data: (typeof operations)[number] }) => { operations.push(data); },
    },
    importBatch: {
      findFirst: async ({ where }: { where: { id: string; userId: string } }) => where.id === batch.id && where.userId === batch.userId ? { ...batch } : null,
      updateMany: async ({ where, data }: { where: { version: number; state: string; expiresAt: { gt: Date } };
        data: { summary: Record<string, unknown> } }) => {
        if (where.version !== batch.version || where.state !== batch.state || !(batch.expiresAt > where.expiresAt.gt)) return { count: 0 };
        batch.version++; batch.summary = data.summary; return { count: 1 };
      },
    },
    importRow: {
      findFirst: async ({ where }: { where: { batchId: string; userId: string; ordinal: number } }) => {
        const found = rows.find((r) => r.batchId === where.batchId && r.userId === where.userId && r.ordinal === where.ordinal) ?? null;
        await hooks.afterRowRead?.();
        return found;
      },
      update: async ({ where, data }: { where: { batchId_ordinal: { ordinal: number } }; data: Partial<Row> }) => {
        const target = rows.find((r) => r.ordinal === where.batchId_ordinal.ordinal)!;
        Object.assign(target, data, { corrections: data.corrections === Prisma.DbNull ? null : data.corrections });
      },
    },
    category: {
      findFirst: async ({ where }: { where: { id: string; userId: string; direction: string } }) =>
        categories.find((c) => c.id === where.id && c.userId === where.userId && c.direction === where.direction) ?? null,
    },
  };
  const prisma = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaService;
  const sessions = { authorizeWrite: async () => undefined } as unknown as SessionService;
  return { service: new ImportPreviewService(prisma, sessions), batch, rows, operations, hooks };
}

const code = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) {
    if (error instanceof HttpException) return [error.getStatus(), (error.getResponse() as { code?: string }).code];
    throw error;
  }
  return 'resolved';
};
const update = (over: Partial<RowUpdate> = {}): RowUpdate => ({ version: 1, source: source(2), decision: 'skip', ...over });

describe('逐行审阅写入', () => {
  it('修正与决策同一请求原子生效、版本递增并更新待处理计数；不写账目或证据', async () => {
    const { service, batch, rows } = fixture();
    await expect(service.updateRow(owner, id, 1, key, update({ source: source(3), corrections: { direction: 'income', categoryId: category },
      decision: 'include' }))).resolves.toEqual({ id, ordinal: 1, version: 2 });
    expect(rows[1]).toMatchObject({ decision: 'include', corrections: { direction: 'income', categoryId: category } });
    expect(batch.version).toBe(2);
    expect(batch.summary.review).toEqual({ include: 2, skip: 0, pendingInvalid: 0, pendingConfirmation: 0, pendingDuplicate: 1 });
  });
  it('合法候选可改为不入账，异常候选未满足条件不得入账', async () => {
    const { service, rows, batch } = fixture();
    await service.updateRow(owner, id, 0, key, update());
    expect(rows[0]!.decision).toBe('skip');
    expect(batch.summary.review).toMatchObject({ include: 0, skip: 1 });
    expect(await code(service.updateRow(owner, id, 1, 'x'.repeat(32), update({ version: 2, source: source(3), decision: 'include' }))))
      .toEqual([409, 'IMPORT_ROW_NOT_ELIGIBLE']);
    expect(batch.version).toBe(2);
  });
  it('重复项需显式覆盖才可入账，撤销覆盖时已入账的决策被拒绝', async () => {
    const { service, rows } = fixture();
    expect(await code(service.updateRow(owner, id, 2, key, update({ source: source(4), decision: 'include' })))).toEqual([409, 'IMPORT_ROW_NOT_ELIGIBLE']);
    await service.updateRow(owner, id, 2, 'y'.repeat(32), update({ source: source(4), duplicateOverride: true, decision: 'include' }));
    expect(rows[2]).toMatchObject({ duplicateOverride: true, decision: 'include' });
    expect(await code(service.updateRow(owner, id, 2, 'z'.repeat(32), update({ version: 2, source: source(4), duplicateOverride: false, decision: undefined }))))
      .toEqual([409, 'IMPORT_ROW_NOT_ELIGIBLE']);
    expect(await code(service.updateRow(owner, id, 0, 'w'.repeat(32), update({ version: 2, duplicateOverride: true, decision: undefined }))))
      .toEqual([409, 'IMPORT_ROW_NOT_ELIGIBLE']);
  });
  it('分类必须属于本人且与生效方向一致', async () => {
    const { service } = fixture();
    expect(await code(service.updateRow(owner, id, 0, key, update({ corrections: { categoryId: category } })))).toEqual([400, 'CATEGORY_UNAVAILABLE']);
    expect(await code(service.updateRow(owner, id, 1, key, update({ source: source(3), corrections: { categoryId: category } })))).toEqual([400, 'CATEGORY_UNAVAILABLE']);
    expect(await code(service.updateRow(owner, id, 0, key, update({ corrections: { categoryId: 'd'.repeat(32), direction: 'income' } })))).toEqual([400, 'CATEGORY_UNAVAILABLE']);
  });
  it('已保存的分类事后失效时仍可改为不入账，但不能入账', async () => {
    const { service, rows } = fixture();
    rows[0]!.corrections = { categoryId: 'e'.repeat(32) };
    rows[0]!.decision = 'skip';
    expect(await code(service.updateRow(owner, id, 0, key, update({ decision: 'include' })))).toEqual([400, 'CATEGORY_UNAVAILABLE']);
    await expect(service.updateRow(owner, id, 0, 'p'.repeat(32), update({ decision: 'skip' }))).resolves.toMatchObject({ version: 2 });
  });
  it('他人批次、越界行、伪造行定位、旧版本、终态和旧批次均有明确返回', async () => {
    const { service, batch } = fixture();
    expect(await code(service.updateRow(other, id, 0, key, update()))).toEqual([404, undefined]);
    expect(await code(service.updateRow(owner, id, 9, key, update()))).toEqual([404, undefined]);
    expect(await code(service.updateRow(owner, id, 0, key, update({ source: source(3) })))).toEqual([400, 'INVALID_REQUEST']);
    expect(await code(service.updateRow(owner, id, 0, key, update({ source: { sheet: '其他', row: 2 } })))).toEqual([400, 'INVALID_REQUEST']);
    expect(await code(service.updateRow(owner, id, 0, key, update({ version: 2 })))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.expiresAt = new Date(Date.now() - 1);
    expect(await code(service.updateRow(owner, id, 0, key, update()))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.expiresAt = new Date(Date.now() + 3600000); batch.state = 'cancelled';
    expect(await code(service.updateRow(owner, id, 0, key, update()))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.state = 'preview_ready'; batch.summary = { total: 3, stagingVersion: 1 };
    expect(await code(service.updateRow(owner, id, 0, key, update()))).toEqual([409, 'IMPORT_REVIEW_UNAVAILABLE']);
    expect(batch.version).toBe(1);
  });
  it('同键同载荷重放首次结果，同键异载荷冲突，不重复递增版本', async () => {
    const { service, batch, operations } = fixture();
    const first = await service.updateRow(owner, id, 0, key, update());
    expect(await service.updateRow(owner, id, 0, key, update())).toEqual(first);
    expect(batch.version).toBe(2); expect(operations).toHaveLength(1);
    expect(operations[0]!.keyHash).not.toContain(key);
    expect(await code(service.updateRow(owner, id, 0, key, update({ decision: 'include' })))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await code(service.updateRow(owner, id, 0, key, update({ corrections: { merchant: null } })))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });
  it('读取时未到期、写入前跨过到期时间：写入点复核到期，不递增版本也不保存', async () => {
    const { service, batch, rows, operations, hooks } = fixture();
    batch.expiresAt = new Date(Date.now() + 30);
    hooks.afterRowRead = () => new Promise((done) => setTimeout(done, 60));
    expect(await code(service.updateRow(owner, id, 0, key, update()))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    expect(batch.version).toBe(1); expect(rows[0]!.decision).toBeNull(); expect(operations).toHaveLength(0);
  });
  it('与清理竞争：读取后批次被清理置为到期，写入失败且不留部分状态', async () => {
    const { service, batch, rows, operations, hooks } = fixture();
    hooks.afterRowRead = () => { batch.state = 'expired'; };
    expect(await code(service.updateRow(owner, id, 0, key, update()))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    expect(batch.version).toBe(1); expect(rows[0]!.decision).toBeNull(); expect(operations).toHaveLength(0);
  });
  it('清空修正恢复解析值；同一版本的第二个不同请求因版本冲突失败', async () => {
    const { service, rows } = fixture();
    await service.updateRow(owner, id, 1, key, update({ source: source(3), corrections: { direction: 'income' } }));
    expect(await code(service.updateRow(owner, id, 0, 'q'.repeat(32), update()))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    await service.updateRow(owner, id, 1, 'r'.repeat(32), update({ version: 2, source: source(3), corrections: null, decision: undefined }));
    expect(rows[1]!.corrections).toBeNull();
  });
});
