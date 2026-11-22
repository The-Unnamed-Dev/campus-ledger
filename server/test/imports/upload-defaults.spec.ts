import { readFileSync } from 'node:fs';
import type { SessionService } from '../../src/auth/session.service.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const owner = { userId: 'u'.repeat(32), sessionId: 's' };
const key = 'k'.repeat(48);
const bytes = readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url));

type Row = {
  batchId: string; userId: string; ordinal: number; data: { kind?: string };
  sourceKey: string | null; duplicate: string | null; duplicateOverride: boolean;
  decision: string | null; decisionSource: string | null; corrections: unknown;
};

/** Enough of the Prisma filter shapes that `defaultableRow` builds. */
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

function harness() {
  const batches: Array<Record<string, unknown>> = [];
  const rows: Row[] = [];
  const operations: Array<Record<string, unknown>> = [];
  const tx = {
    $queryRaw: async () => [],
    importOperation: {
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => { operations.push(data); },
    },
    importBatch: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const batch = { ...data };
        batches.push(batch);
        return batch;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const batch = batches.find((item) => item['id'] === where.id)!;
        Object.assign(batch, data);
        return batch;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        batches.find((item) => item['id'] === where['id'] && item['userId'] === where['userId']) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) =>
        batches.find((item) => item['id'] === where.id)!,
    },
    importRow: {
      createMany: async ({ data }: { data: Row[] }) => {
        // Prisma 会用列默认值补 null；fake tx 必须显式补上，否则 filter 里的 `decision: null` 匹配不到。
        rows.push(...data.map((row) => ({
          ...row,
          decision: row.decision ?? null,
          decisionSource: row.decisionSource ?? null,
          corrections: row.corrections ?? null,
          duplicate: row.duplicate ?? null,
        })));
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
    importMerchantAlias: { findMany: async () => [] },
    importSourceEvidence: { findMany: async () => [] },
    category: { findMany: async () => [], findFirst: async () => null },
  };
  const prisma = {
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as PrismaService;
  const sessions = { authorizeWrite: async () => undefined } as unknown as SessionService;
  return { service: new ImportPreviewService(prisma, sessions), batches, rows };
}

describe('上传即套用默认决策', () => {
  it('无异常行在上传响应里就已经落成「自动」，异常行保持未决定', async () => {
    const { service, batches, rows } = harness();
    const state = await service.upload(owner, key, bytes) as { id: string; version: number; state: string };

    expect(state.state).toBe('preview_ready');
    expect(rows.length).toBeGreaterThan(0);
    // 有可默认的行时版本前进一格，客户端拿到的就是新版本，不需要再点一次。
    expect(state.version).toBe(2);
    expect(batches[0]!['version']).toBe(2);

    const defaulted = rows.filter((row) => row.decision === 'include' && row.decisionSource === 'auto');
    expect(defaulted.length).toBeGreaterThan(0);
    // 只有 kind=ready 的行可以被默认；需确认、无法解析、重复的行必须留给人处理。
    for (const row of defaulted) expect(row.data.kind).toBe('ready');
    for (const row of rows.filter((item) => item.data.kind !== 'ready')) {
      expect(row.decision).toBeNull();
      expect(row.decisionSource).toBeNull();
    }
  });

  it('默认后的选中汇总写回 batch.summary，版本与之一致', async () => {
    const { service, batches, rows } = harness();
    await service.upload(owner, key, bytes);
    const summary = batches[0]!['summary'] as { selected?: { version: number; count: number } };
    expect(summary.selected?.version).toBe(2);
    expect(summary.selected?.count).toBe(
      rows.filter((row) => row.decision === 'include').length,
    );
  });
});
