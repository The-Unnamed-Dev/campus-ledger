import { HttpException } from '@nestjs/common';
import type { SessionService } from '../../src/auth/session.service.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import { sourceKeyOf, type StagedPreview } from '../../src/imports/import-review.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const owner = { userId: 'u'.repeat(32), sessionId: 's' }, other = { userId: 'v'.repeat(32), sessionId: 't' };
const id = 'b'.repeat(32), key = 'k'.repeat(32);

const ready = (row: number, over: Partial<NonNullable<StagedPreview['normalized']>> = {}): StagedPreview => ({
  kind: 'ready', source: { sheet: '账单', row }, problems: [], sourceFields: null, sourceTime: null,
  normalized: { occurredAt: '2026-01-02T12:30:45+08:00', occurredOn: '2026-01-02', direction: 'expense', amountMinor: '1230',
    refundAmountMinor: null, transactionType: '商户消费', status: '支付成功', merchant: '商户', product: null, remark: null,
    note: null, paymentMethod: null, transactionId: `T-${row}`, merchantOrderId: null, ...over } });

interface Row {
  batchId: string; userId: string; ordinal: number; data: StagedPreview; sourceKey: string | null; duplicate: string | null;
  duplicateOf: number | null; duplicateOverride: boolean; decision: string | null; decisionSource?: string | null;
  corrections: unknown;
}

interface Operation {
  userId: string; operation: string; keyHash: string; fingerprint: string; batchId: string; resultVersion: number;
  receipt?: unknown;
}

function fixture() {
  const batch = { id, userId: owner.userId, state: 'preview_ready', version: 1, createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    summary: { total: 5, stagingVersion: 3,
      review: { include: 3, skip: 0, pendingInvalid: 0, pendingConfirmation: 1, pendingDuplicate: 1 } } as Record<string, unknown> };
  const row = (ordinal: number, data: StagedPreview, over: Partial<Row> = {}): Row => ({ batchId: id, userId: owner.userId, ordinal,
    data, sourceKey: sourceKeyOf(data.normalized!.transactionId), duplicate: null, duplicateOf: null, duplicateOverride: false,
    decision: null, decisionSource: null, corrections: null, ...over });
  const rows: Row[] = [
    row(0, ready(2)),
    row(1, ready(3, { direction: 'income', amountMinor: '500' })),
    // Already edited by the user but not decided: the default pass must not decide it for them.
    row(2, ready(4), { corrections: { merchant: '学校食堂' } }),
    row(3, { ...ready(5), kind: 'needs_confirmation', problems: [{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }],
      normalized: { ...ready(5).normalized!, direction: null } }),
    row(4, ready(6), { duplicate: 'history' }),
  ];
  const operations: Operation[] = [];
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async ({ where: { userId_operation_keyHash: w } }: { where: { userId_operation_keyHash: { userId: string; operation: string; keyHash: string } } }) =>
        operations.find((o) => o.userId === w.userId && o.operation === w.operation && o.keyHash === w.keyHash) ?? null,
      create: async ({ data }: { data: Operation }) => { operations.push(data); },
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
      findMany: async ({ where }: { where: { batchId: string; userId: string; decision: string } }) =>
        rows.filter((r) => r.batchId === where.batchId && r.userId === where.userId && r.decision === where.decision),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: { decision: string; decisionSource: string } }) => {
        const matched = rows.filter((r) => r.batchId === where['batchId'] && r.userId === where['userId']
          && (where['decision'] === null ? r.decision === null : r.decision === where['decision'])
          && (where['duplicate'] === null ? r.duplicate === null : r.duplicate === where['duplicate'])
          && r.sourceKey !== null && r.corrections === null && r.data.kind === 'ready');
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

describe('批量套用默认决策', () => {
  it('只对无重复、无修正、解析正常的行写 include，重复与需确认的行保持未决定', async () => {
    const { service, rows, batch } = fixture();
    await expect(service.applyDefaults(owner, id, 1, key)).resolves.toEqual({ id, version: 2, applied: 2 });
    expect(rows[0]).toMatchObject({ decision: 'include', decisionSource: 'auto' });
    expect(rows[1]).toMatchObject({ decision: 'include', decisionSource: 'auto' });
    expect(rows[2]).toMatchObject({ decision: null, corrections: { merchant: '学校食堂' } });
    expect(rows[3]).toMatchObject({ decision: null, decisionSource: null });
    expect(rows[4]).toMatchObject({ decision: null });
    expect(batch.version).toBe(2);
  });

  it('从不写 skip：整批没有一行因为默认而被放弃', async () => {
    const { service, rows } = fixture();
    await service.applyDefaults(owner, id, 1, key);
    expect(rows.some((r) => r.decision === 'skip')).toBe(false);
  });

  it('按实际入账行重算已选汇总，而不是沿用旧的缓存', async () => {
    const { service, batch } = fixture();
    batch.summary.selected = { version: 1, count: 0, incomeMinor: '0', expenseMinor: '0' };
    await service.applyDefaults(owner, id, 1, key);
    expect(batch.summary.selected).toEqual({ version: 2, count: 2, incomeMinor: '500', expenseMinor: '1230' });
  });

  it('再次执行不会把用户改过的行翻回 include，且没有可套用的行时不递增版本', async () => {
    const { service, rows, batch } = fixture();
    await service.applyDefaults(owner, id, 1, key);
    rows[0]!.decision = 'skip'; rows[0]!.decisionSource = 'user';
    await expect(service.applyDefaults(owner, id, 2, 'z'.repeat(32))).resolves.toEqual({ id, version: 2, applied: 0 });
    expect(rows[0]).toMatchObject({ decision: 'skip', decisionSource: 'user' });
    expect(batch.version).toBe(2);
  });

  it('同键同载荷重放首次结果；同键异版本冲突', async () => {
    const { service, batch, operations } = fixture();
    const first = await service.applyDefaults(owner, id, 1, key);
    await expect(service.applyDefaults(owner, id, 1, key)).resolves.toEqual(first);
    expect(batch.version).toBe(2);
    expect(operations).toHaveLength(1);
    expect(operations[0]!.keyHash).not.toContain(key);
    expect(await code(service.applyDefaults(owner, id, 2, key))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('他人批次、旧版本、终态、过期与不可审阅批次均有明确返回', async () => {
    const { service, batch, rows } = fixture();
    expect(await code(service.applyDefaults(other, id, 1, key))).toEqual([404, undefined]);
    expect(await code(service.applyDefaults(owner, id, 2, key))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.state = 'cancelled';
    expect(await code(service.applyDefaults(owner, id, 1, key))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.state = 'preview_ready'; batch.expiresAt = new Date(Date.now() - 1);
    expect(await code(service.applyDefaults(owner, id, 1, key))).toEqual([409, 'IMPORT_VERSION_CONFLICT']);
    batch.expiresAt = new Date(Date.now() + 3_600_000); batch.summary = { total: 5, stagingVersion: 1 };
    expect(await code(service.applyDefaults(owner, id, 1, key))).toEqual([409, 'IMPORT_REVIEW_UNAVAILABLE']);
    expect(batch.version).toBe(1);
    expect(rows.every((r) => r.decision === null)).toBe(true);
  });
});
