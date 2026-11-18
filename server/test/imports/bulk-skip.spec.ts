import { HttpException } from '@nestjs/common';
import type { SessionService } from '../../src/auth/session.service.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import { sourceKeyOf, type StagedPreview } from '../../src/imports/import-review.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const owner = { userId: 'u'.repeat(32), sessionId: 's' }, other = { userId: 'v'.repeat(32), sessionId: 't' };
const id = 'b'.repeat(32), key = 'k'.repeat(32);

const ready = (row: number): StagedPreview => ({
  kind: 'ready', source: { sheet: '账单', row }, problems: [], sourceFields: null, sourceTime: null,
  normalized: { occurredAt: '2026-01-02T12:30:45+08:00', occurredOn: '2026-01-02', direction: 'expense', amountMinor: '1230',
    refundAmountMinor: null, transactionType: '商户消费', status: '支付成功', merchant: '商户', product: null, remark: null,
    note: null, paymentMethod: null, transactionId: `T-${row}`, merchantOrderId: null } });

interface Row {
  batchId: string; userId: string; ordinal: number; data: StagedPreview; sourceKey: string | null; duplicate: string | null;
  duplicateOf: number | null; duplicateOverride: boolean; decision: string | null; decisionSource: string | null;
  corrections: unknown;
}

type Where = Record<string, unknown>;

/** Enough of the Prisma row filter for the shapes the bulk-skip path builds. */
function matches(row: Row, where: Where): boolean {
  if (where['batchId'] !== undefined && row.batchId !== where['batchId']) return false;
  if (where['userId'] !== undefined && row.userId !== where['userId']) return false;
  if (Object.hasOwn(where, 'decision')) {
    const decision = where['decision'];
    if (decision === null ? row.decision !== null : row.decision !== decision) return false;
  }
  if (where['decisionSource'] !== undefined && row.decisionSource !== where['decisionSource']) return false;
  const ordinal = where['ordinal'] as { in?: number[]; notIn?: number[] } | undefined;
  if (ordinal?.in && !ordinal.in.includes(row.ordinal)) return false;
  if (ordinal?.notIn && ordinal.notIn.includes(row.ordinal)) return false;
  if (Object.hasOwn(where, 'duplicate')) {
    const duplicate = where['duplicate'] as null | { not: null };
    if (duplicate === null ? row.duplicate !== null : row.duplicate === null) return false;
  }
  const corrections = where['corrections'] as { not?: unknown } | undefined;
  // The stub only needs `not: DbNull` — "the user edited this row".
  if (corrections && row.corrections === null) return false;
  const data = where['data'] as { path: string; equals: unknown } | undefined;
  if (data && row.data.kind !== data.equals) return false;
  const or = where['OR'] as Where[] | undefined;
  if (or && !or.some((branch) => matches(row, branch))) return false;
  return true;
}

function fixture() {
  const batch = { id, userId: owner.userId, state: 'preview_ready', version: 1, createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    summary: { total: 6, stagingVersion: 3,
      review: { include: 2, skip: 0, pendingInvalid: 1, pendingConfirmation: 1, pendingDuplicate: 1 } } as Record<string, unknown> };
  const row = (ordinal: number, data: StagedPreview, over: Partial<Row> = {}): Row => ({ batchId: id, userId: owner.userId, ordinal,
    data, sourceKey: data.normalized ? sourceKeyOf(data.normalized.transactionId) : null, duplicate: null, duplicateOf: null, duplicateOverride: false,
    decision: null, decisionSource: null, corrections: null, ...over });
  const rows: Row[] = [
    row(0, ready(2)),
    // 与账本已有记录重复
    row(1, ready(3), { duplicate: 'history', duplicateOf: 0 }),
    // 方向未知，需要用户补确认
    row(2, { ...ready(4), kind: 'needs_confirmation', problems: [{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }],
      normalized: { ...ready(4).normalized!, direction: null } }),
    // 解析不出来
    row(3, { ...ready(5), kind: 'invalid', problems: [{ code: 'AMOUNT_UNPARSABLE' }], normalized: null }),
    // 干净且已被默认确认：批量跳过不得回滚它
    row(4, ready(6), { decision: 'include', decisionSource: 'auto' }),
    // 用户改过但还没决定
    row(5, ready(7), { corrections: { merchant: '学校食堂' } }),
  ];
  const operations: Array<{ userId: string; operation: string; keyHash: string; fingerprint: string; batchId: string;
    resultVersion: number; receipt?: unknown }> = [];
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async ({ where: { userId_operation_keyHash: w } }: { where: { userId_operation_keyHash: { userId: string;
        operation: string; keyHash: string } } }) =>
        operations.find((o) => o.userId === w.userId && o.operation === w.operation && o.keyHash === w.keyHash) ?? null,
      create: async ({ data }: { data: (typeof operations)[number] }) => { operations.push(data); },
    },
    importBatch: {
      findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
        where.id === batch.id && where.userId === batch.userId ? { ...batch } : null,
      updateMany: async ({ where, data }: { where: { version: number; state: string; expiresAt: { gt: Date } };
        data: { summary: Record<string, unknown> } }) => {
        if (where.version !== batch.version || where.state !== batch.state || !(batch.expiresAt > where.expiresAt.gt)) return { count: 0 };
        batch.version++; batch.summary = data.summary; return { count: 1 };
      },
    },
    importRow: {
      findMany: async ({ where }: { where: Where }) => rows.filter((item) => matches(item, where)),
      updateMany: async ({ where, data }: { where: Where; data: { decision: string; decisionSource: string } }) => {
        const matched = rows.filter((item) => matches(item, where));
        for (const target of matched) Object.assign(target, data);
        return { count: matched.length };
      },
    },
  };
  const prisma = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaService;
  const sessions = { authorizeWrite: async () => undefined } as unknown as SessionService;
  return { service: new ImportPreviewService(prisma, sessions), batch, rows, operations };
}

const code = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) {
    if (error instanceof HttpException) return [error.getStatus(), (error.getResponse() as { code?: string }).code];
    throw error;
  }
  return 'resolved';
};

describe('批量跳过待处理行', () => {
  it('不传 ordinals 时只跳过待核对里的行，干净行与已决定的行都不动', async () => {
    const { service, rows, batch } = fixture();
    await expect(service.bulkSkip(owner, id, 1, key)).resolves.toEqual({ id, version: 2, skipped: 4 });
    expect(rows.filter((item) => item.decision === 'skip').map((item) => item.ordinal)).toEqual([1, 2, 3, 5]);
    expect(rows[0]).toMatchObject({ decision: null });
    expect(rows[4]).toMatchObject({ decision: 'include', decisionSource: 'auto' });
    expect(batch.version).toBe(2);
  });

  it('跳过的行都记为用户决定，分桶计数从待处理挪到 skip', async () => {
    const { service, batch, rows } = fixture();
    await service.bulkSkip(owner, id, 1, key);
    expect(rows.filter((item) => item.decision === 'skip').every((item) => item.decisionSource === 'user')).toBe(true);
    expect(batch.summary.review).toMatchObject({
      // 改过但未决定的那一行原本算在 include 桶里，跳过它就从 include 挪走。
      include: 1, skip: 4, pendingInvalid: 0, pendingConfirmation: 0, pendingDuplicate: 0,
    });
  });

  it('传 ordinals 时按点名改判，已确认的行也能改回来', async () => {
    const { service, rows } = fixture();
    await expect(service.bulkSkip(owner, id, 1, key, [1, 4])).resolves.toEqual({ id, version: 2, skipped: 2 });
    expect(rows[1]).toMatchObject({ decision: 'skip', decisionSource: 'user' });
    // 第 4 行原本是系统自动确认，被点名后改为用户跳过 —— 这正是「已确认」可以反悔的入口。
    expect(rows[4]).toMatchObject({ decision: 'skip', decisionSource: 'user' });
    expect(rows[2]).toMatchObject({ decision: null });
  });

  it('全选后取消个别行：只跳过排除集之外的行', async () => {
    const { service, rows } = fixture();
    await expect(service.bulkSkip(owner, id, 1, key, undefined, [1, 3])).resolves.toEqual({ id, version: 2, skipped: 2 });
    expect(rows[1]).toMatchObject({ decision: null });
    expect(rows[3]).toMatchObject({ decision: null });
    expect(rows.filter((item) => item.decision === 'skip').map((item) => item.ordinal)).toEqual([2, 5]);
  });

  it('从不写 include：批量跳过只会让行不入账', async () => {
    const { service, rows } = fixture();
    await service.bulkSkip(owner, id, 1, key);
    expect(rows.filter((item) => item.decision === 'include').map((item) => item.ordinal)).toEqual([4]);
  });

  it('没有可跳过的行时返回 0 且不递增版本', async () => {
    const { service, batch, rows } = fixture();
    for (const item of rows) item.decision = item.decision ?? 'skip';
    await expect(service.bulkSkip(owner, id, 1, key)).resolves.toEqual({ id, version: 1, skipped: 0 });
    expect(batch.version).toBe(1);
  });

  it('同键同载荷重放首次结果；同键异版本冲突', async () => {
    const { service, batch, operations } = fixture();
    const first = await service.bulkSkip(owner, id, 1, key);
    await expect(service.bulkSkip(owner, id, 1, key)).resolves.toEqual(first);
    expect(batch.version).toBe(2);
    expect(operations).toHaveLength(1);
    expect(operations[0]!.keyHash).not.toContain(key);
    expect(await code(service.bulkSkip(owner, id, 2, key))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('他人批次、旧版本、终态与不可审阅批次都有明确返回', async () => {
    const { service, batch, rows } = fixture();
    expect(await code(service.bulkSkip(other, id, 1, key))).toEqual([404, undefined]);
    expect(await code(service.bulkSkip(owner, id, 2, key))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.state = 'cancelled';
    expect(await code(service.bulkSkip(owner, id, 1, key))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.state = 'preview_ready'; batch.summary = { total: 6, stagingVersion: 1 };
    expect(await code(service.bulkSkip(owner, id, 1, key))).toEqual([409, 'IMPORT_REVIEW_UNAVAILABLE']);
    expect(batch.version).toBe(1);
    expect(rows.every((item) => item.decision === null || item.decision === 'include')).toBe(true);
  });
  it('批量确认只对能入账的行生效，其余如实回报 blocked', async () => {
    const { service, rows } = fixture();
    // 待核对范围是 1/2/3/5 行，其中只有第 5 行（改过但可入账）能确认，其余三行仍有阻断项。
    await expect(service.bulkDecide(owner, id, 1, key, 'include', { scope: 'review' }))
      .resolves.toEqual({ id, version: 2, applied: 1, blocked: 3 });
    expect(rows[5]).toMatchObject({ decision: 'include', decisionSource: 'user' });
    expect(rows[1]).toMatchObject({ decision: null });
    expect(rows[2]).toMatchObject({ decision: null });
    expect(rows[3]).toMatchObject({ decision: null });
  });

  it('已确认页签可以整批改回入账', async () => {
    const { service, rows } = fixture();
    await expect(service.bulkSkip(owner, id, 1, key, [5])).resolves.toEqual({ id, version: 2, skipped: 1 });
    expect(rows[5]).toMatchObject({ decision: 'skip', decisionSource: 'user' });
    // 已确认 = 用户表过态的行，无论当初确认还是跳过。
    await expect(service.bulkDecide(owner, id, 2, 'j'.repeat(32), 'include', { scope: 'confirmed' }))
      .resolves.toEqual({ id, version: 3, applied: 1, blocked: 0 });
    expect(rows[5]).toMatchObject({ decision: 'include', decisionSource: 'user' });
  });
});
