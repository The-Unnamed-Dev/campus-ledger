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

/** Enough of the Prisma row filter for the shapes the preview service builds. */
function matches(row: Row, where: Where): boolean {
  if (where['batchId'] !== undefined && row.batchId !== where['batchId']) return false;
  if (where['userId'] !== undefined && row.userId !== where['userId']) return false;
  if (where['ordinal'] !== undefined && row.ordinal !== where['ordinal']) return false;
  if (Object.hasOwn(where, 'decision')) {
    const decision = where['decision'];
    if (decision === null ? row.decision !== null : row.decision !== decision) return false;
  }
  if (Object.hasOwn(where, 'duplicate')) {
    const duplicate = where['duplicate'] as null | { not: null };
    if (duplicate === null ? row.duplicate !== null : row.duplicate === null) return false;
  }
  const sourceKey = where['sourceKey'] as { not: null } | undefined;
  if (sourceKey && row.sourceKey === null) return false;
  const corrections = where['corrections'] as { equals?: unknown; not?: unknown } | undefined;
  if (corrections) {
    // equals: AnyNull selects untouched rows; not: DbNull selects edited ones.
    const wantNull = Object.hasOwn(corrections, 'equals');
    if ((row.corrections === null) !== wantNull) return false;
  }
  const data = where['data'] as { path: string; equals: unknown } | undefined;
  if (data && row.data.kind !== data.equals) return false;
  const or = where['OR'] as Where[] | undefined;
  return !or || or.some((clause) => matches(row, clause));
}

function fixture() {
  const batch = { id, userId: owner.userId, state: 'preview_ready', version: 1, createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    summary: { total: 7, stagingVersion: 3,
      review: { include: 4, skip: 0, pendingInvalid: 1, pendingConfirmation: 1, pendingDuplicate: 1 } } as Record<string, unknown> };
  const row = (ordinal: number, data: StagedPreview, over: Partial<Row> = {}): Row => ({ batchId: id, userId: owner.userId, ordinal,
    data, sourceKey: data.normalized ? sourceKeyOf(data.normalized.transactionId) : null, duplicate: null, duplicateOf: null,
    duplicateOverride: false, decision: null, decisionSource: null, corrections: null, ...over });
  const rows: Row[] = [
    row(0, ready(2)),
    row(1, ready(3)),
    // Edited by the user but never decided: the default pass leaves it alone, so it still needs a decision.
    row(2, ready(4), { corrections: { merchant: '学校食堂' } }),
    row(3, { ...ready(5), kind: 'needs_confirmation', problems: [{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }] }),
    row(4, { ...ready(6), kind: 'invalid', problems: [{ code: 'INVALID_AMOUNT', field: 'amount' }], normalized: null }),
    row(5, ready(7), { duplicate: 'history' }),
    row(6, ready(8), { decision: 'include', decisionSource: 'auto' }),
  ];
  const operations: Array<Record<string, unknown>> = [];
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async ({ where: { userId_operation_keyHash: w } }: { where: { userId_operation_keyHash: Record<string, string> } }) =>
        operations.find((o) => o['userId'] === w['userId'] && o['operation'] === w['operation'] && o['keyHash'] === w['keyHash']) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => { operations.push(data); },
    },
    importBatch: {
      findFirst: async ({ where }: { where: Where }) =>
        where['id'] === batch.id && where['userId'] === batch.userId ? { ...batch } : null,
      updateMany: async ({ where, data }: { where: Where; data: { version: { increment: number }; summary?: unknown } }) => {
        const expiry = (where['expiresAt'] as { gt: Date }).gt;
        if (where['version'] !== batch.version || where['state'] !== batch.state || !(batch.expiresAt > expiry)) return { count: 0 };
        batch.version += data.version.increment;
        if (data.summary !== undefined) batch.summary = data.summary as Record<string, unknown>;
        return { count: 1 };
      },
    },
    category: { findMany: async () => [], findFirst: async () => null },
    importRow: {
      findMany: async ({ where, take, skip }: { where: Where; take?: number; skip?: number }) => {
        const found = rows.filter((r) => matches(r, where)).sort((a, b) => a.ordinal - b.ordinal);
        return typeof skip === 'number' ? found.slice(skip, skip + (take ?? found.length)) : found.slice(0, take);
      },
      findFirst: async ({ where }: { where: Where }) => rows.find((r) => matches(r, where)) ?? null,
      count: async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where)).length,
      groupBy: async ({ where }: { where: Where }) => {
        const groups = new Map<string, { decision: string | null; decisionSource: string | null; _count: { _all: number } }>();
        for (const row of rows.filter((r) => matches(r, where))) {
          const group = groups.get(`${row.decision}/${row.decisionSource}`)
            ?? { decision: row.decision, decisionSource: row.decisionSource, _count: { _all: 0 } };
          group._count._all += 1;
          groups.set(`${row.decision}/${row.decisionSource}`, group);
        }
        return [...groups.values()];
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const matched = rows.filter((r) => matches(r, where));
        for (const target of matched) Object.assign(target, data);
        return { count: matched.length };
      },
      update: async ({ where, data }: { where: { batchId_ordinal: { batchId: string; ordinal: number } }; data: Partial<Row> }) => {
        const target = rows.find((r) => r.batchId === where.batchId_ordinal.batchId && r.ordinal === where.batchId_ordinal.ordinal);
        if (target) Object.assign(target, data);
        return target;
      },
    },
  };
  const prisma = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaService;
  const sessions = { authorizeWrite: async () => undefined } as unknown as SessionService;
  return { service: new ImportPreviewService(prisma, sessions), batch, rows };
}



interface View {
  pagination: { totalRows: number; reviewRows: number };
  rows: Array<{ ordinal: number }>;
  summary: { review: Record<string, number> } | null;
}
const view = (preview: unknown) => preview as View;
const counts = (preview: View) => preview.summary!.review!;

describe('预览里的默认确认计数', () => {
  it('区分系统自动确认、用户确认、还能自动确认和改过未决定的行', async () => {
    const { service } = fixture();
    const preview = await service.get(owner, id, 1, { number: 1, limit: 20, filter: 'all' }) as unknown as View;
    expect(counts(preview)).toMatchObject({ autoInclude: 1, userInclude: 0, pendingAuto: 2, pendingEdited: 1 });
  });

  it('待核对只统计还没有决定的行，已处理的不再占着列表', async () => {
    const { service } = fixture();
    const before = await service.get(owner, id, 1, { number: 1, limit: 20, filter: 'review' }) as unknown as View;
    // 需确认、无法解析、疑似重复、改过未决定四行都还没定。
    expect(before.pagination).toMatchObject({ totalRows: 4, reviewRows: 4 });

    await service.applyDefaults(owner, id, 1, key);
    const after = await service.get(owner, id, 2, { number: 1, limit: 20, filter: 'review' }) as unknown as View;
    // 干净行已不用再问，其余四行仍在等用户。
    expect(after.pagination).toMatchObject({ totalRows: 4, reviewRows: 4 });
    expect(counts(after)).toMatchObject({ autoInclude: 3, pendingAuto: 0, pendingEdited: 1 });
  });

  it('用户逐行处理后计数跟着bucket迁移，未决定数归零但改过的行仍要单独处理', async () => {
    const { service, rows } = fixture();
    await service.applyDefaults(owner, id, 1, key);
    // 跳过一行自动确认的行，再把改过的那行选为入账。
    await service.updateRow(owner, id, 0, '1'.repeat(32), { version: 2, source: rows[0]!.data.source, decision: 'skip' });
    const preview = await service.get(owner, id, 3, { number: 1, limit: 20, filter: 'all' }) as unknown as View;
    expect(counts(preview)).toMatchObject({ autoInclude: 2, userInclude: 0, skip: 1, pendingAuto: 0, pendingEdited: 1 });
    expect((view(await service.get(owner, id, 3, { number: 1, limit: 20, filter: 'review' }))).pagination)
      .toMatchObject({ totalRows: 4 });
  });

  it('自动确认的页签只列系统写下的行', async () => {
    const { service } = fixture();
    await service.applyDefaults(owner, id, 1, key);
    const auto = await service.get(owner, id, 2, { number: 1, limit: 20, filter: 'auto' }) as unknown as View;
    expect(auto.pagination).toMatchObject({ totalRows: 3 });
    expect(auto.rows.map((row: { ordinal: number }) => row.ordinal)).toEqual([0, 1, 6]);
  });

  it('他人批次读不到预览', async () => {
    const { service } = fixture();
    await expect(service.get(other, id, 1, { number: 1, limit: 20, filter: 'all' })).rejects.toBeDefined();
  });
});
