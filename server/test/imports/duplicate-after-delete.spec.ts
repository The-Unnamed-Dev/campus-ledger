/**
 * #118：重复判定看「账目还在不在」，不看「证据还在不在」。
 *
 * 背景：删除账目时证据会保留（供审计）。原实现按证据判重复，导致两种错：
 * 同一来源有两条记录时，删干净与否结果不一致，甚至删完仍提示重复。
 * 现在的规则：只要该来源还有一笔活着的账目就算重复；全部删掉后重新上传可以正常入账。
 */
import { readFileSync } from 'node:fs';
import type { SessionService } from '../../src/auth/session.service.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const owner = { userId: 'u'.repeat(32), sessionId: 's' };
const key = 'k'.repeat(48);
const bytes = readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url));
const evidenceEntry = 'e'.repeat(32);

type Row = {
  batchId: string; userId: string; ordinal: number; data: { kind?: string };
  sourceKey: string | null; duplicate: string | null; duplicateOverride: boolean;
  decision: string | null; decisionSource: string | null; corrections: unknown;
};

function matches(row: Row, where: Record<string, unknown>): boolean {
  if (where['batchId'] !== undefined && row.batchId !== where['batchId']) return false;
  if (where['userId'] !== undefined && row.userId !== where['userId']) return false;
  if (Object.hasOwn(where, 'decision')) {
    const decision = where['decision'];
    if (decision === null ? row.decision !== null : row.decision !== decision) return false;
  }
  if (Object.hasOwn(where, 'duplicate')) {
    if (where['duplicate'] === null ? row.duplicate !== null : row.duplicate === null) return false;
  }
  if (where['sourceKey'] && row.sourceKey === null) return false;
  if (where['corrections']) {
    const wantNull = Object.hasOwn(where['corrections'] as object, 'equals');
    if ((row.corrections === null) !== wantNull) return false;
  }
  const data = where['data'] as { equals: unknown } | undefined;
  return !data || row.data?.kind === data.equals;
}

/** `alive` 表示证据对应的账目是否还留在账本里。 */
function harness(alive: boolean) {
  const batches: Array<Record<string, unknown>> = [];
  const rows: Row[] = [];
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async () => null,
      create: async () => undefined,
    },
    importBatch: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const batch = { ...data }; batches.push(batch); return batch; },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const batch = batches.find((item) => item['id'] === where.id)!;
        Object.assign(batch, data);
        return batch;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        batches.find((item) => item['id'] === where['id'] && item['userId'] === where['userId']) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => batches.find((item) => item['id'] === where.id)!,
    },
    importRow: {
      createMany: async ({ data }: { data: Row[] }) => {
        rows.push(...data.map((row) => ({ ...row, decision: row.decision ?? null,
          decisionSource: row.decisionSource ?? null, corrections: row.corrections ?? null, duplicate: row.duplicate ?? null })));
        return { count: data.length };
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const matched = rows.filter((row) => matches(row, where));
        for (const row of matched) Object.assign(row, data);
        return { count: matched.length };
      },
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
        rows.filter((row) => matches(row, where)).slice(0, take),
      count: async ({ where }: { where: Record<string, unknown> }) => rows.filter((row) => matches(row, where)).length,
      groupBy: async () => [],
    },
    // 每一行都被当成「有历史证据」；区别只在证据指向的账目是否还在。
    importSourceEvidence: {
      findMany: async ({ where }: { where: { sourceKey: { in: string[] } } }) =>
        where.sourceKey.in.map((sourceKey) => ({ sourceKey, entryId: evidenceEntry })),
    },
    ledgerEntry: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        (alive ? where.id.in.map((id) => ({ id })) : []),
    },
    importMerchantAlias: { findMany: async () => [] },
    category: { findMany: async () => [], findFirst: async () => null },
  };
  const prisma = { $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaService;
  const sessions = { authorizeWrite: async () => undefined } as unknown as SessionService;
  return { service: new ImportPreviewService(prisma, sessions), batches, rows };
}

function reviewOf(batches: Array<Record<string, unknown>>) {
  const summary = batches[0]!['summary'] as { review: Record<string, number> };
  return summary.review;
}

describe('#118 删除账目后的重复判定', () => {
  it('证据对应的账目还在账本里：仍然判重复', async () => {
    const { service, batches } = harness(true);
    await service.upload(owner, key, bytes);

    const review = reviewOf(batches);
    expect(review['pendingDuplicate']).toBeGreaterThan(0);
    expect(review['include'] ?? 0).toBe(0);
  });

  it('证据对应的账目已全部删除：不再判重复，可以直接自动确认', async () => {
    const { service, batches, rows } = harness(false);
    await service.upload(owner, key, bytes);

    const review = reviewOf(batches);
    expect(review['pendingDuplicate'] ?? 0).toBe(0);
    // 上传即套用默认决策：这些行已经落成 include + auto，并计入 include 桶。
    const auto = rows.filter((row) => row.decision === 'include' && row.decisionSource === 'auto');
    expect(auto.length).toBeGreaterThan(0);
    expect(review['include']).toBe(auto.length);
  });
});
