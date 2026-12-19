import { jest } from '@jest/globals';
import type { SessionService } from '../../src/auth/session.service.js';
import { ErrorCode } from '../../src/common/errors/error-codes.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import type { LedgerEntryResult, LedgerTransactionScope } from '../../src/ledger/ledger-store.js';
import type { LedgerService } from '../../src/ledger/ledger.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { PlannedExpensesService } from '../../src/planned-expenses/planned-expenses.service.js';
import type {
  PlannedExpenseConversion, PlannedExpensePatch,
} from '../../src/planned-expenses/planned-expense-input.js';
import { DEFAULT_REMINDER_PREFERENCES } from '../../src/reminders/reminder-input.js';

const identity = { userId: 'owner-1', sessionId: 'session-1' };
const other = { userId: 'owner-2', sessionId: 'session-2' };
const now = new Date('2026-11-26T02:00:00.000Z');
const id = 'a'.repeat(32);

type Row = {
  id: string; userId: string; name: string; amountMinor: bigint; categoryId: string | null;
  plannedOn: Date; note: string | null; status: 'planned' | 'converted' | 'canceled';
  createRequestHash: string | null; createSnapshot: unknown;
  lastMutationHash: string | null; lastMutationVersion: number | null;
  convertRequestHash: string | null; convertedEntryId: string | null; convertedAt: Date | null;
  canceledAt: Date | null; deletedAt: Date | null; version: number; createdAt: Date; updatedAt: Date;
};

function row(overrides: Partial<Row> = {}): Row {
  return {
    id, userId: identity.userId, name: '手办', amountMinor: 29_900n, categoryId: null,
    plannedOn: new Date('2026-11-28T00:00:00.000Z'), note: null, status: 'planned',
    createRequestHash: null, createSnapshot: null, lastMutationHash: null, lastMutationVersion: null,
    convertRequestHash: null, convertedEntryId: null, convertedAt: null, canceledAt: null, deletedAt: null,
    version: 1, createdAt: now, updatedAt: now, ...overrides,
  };
}

const day = (value: Date) => value.toISOString().slice(0, 10);

function matches(candidate: Row, where: Record<string, unknown>): boolean {
  const compound = where['userId_id'] as { userId: string; id: string } | undefined;
  if (compound) return candidate.userId === compound.userId && candidate.id === compound.id;
  if (where['userId'] !== undefined && candidate.userId !== where['userId']) return false;
  if (where['status'] !== undefined && candidate.status !== where['status']) return false;
  if (where['deletedAt'] === null && candidate.deletedAt !== null) return false;
  if (where['version'] !== undefined && candidate.version !== where['version']) return false;
  const idFilter = where['id'];
  if (typeof idFilter === 'string' && candidate.id !== idFilter) return false;
  if (idFilter !== null && typeof idFilter === 'object') {
    const inList = (idFilter as { in?: string[] }).in;
    if (inList && !inList.includes(candidate.id)) return false;
    const gt = (idFilter as { gt?: string }).gt;
    if (gt !== undefined && !(candidate.id > gt)) return false;
  }
  for (const field of ['plannedOn', 'createdAt'] as const) {
    const filter = where[field] as Record<string, Date> | undefined;
    if (!filter) continue;
    const value = candidate[field].getTime();
    if (filter['lte'] && value > filter['lte'].getTime()) return false;
    if (filter['gt'] && value <= filter['gt'].getTime()) return false;
  }
  const or = where['OR'];
  if (Array.isArray(or) && !or.some((branch) => matches(candidate, branch as Record<string, unknown>))) {
    return false;
  }
  return true;
}

interface Hooks {
  /** 注入「某一步更新失败」：返回 true 时该次 updateMany 抛错。 */
  failUpdate?: (where: Record<string, unknown>, data: Record<string, unknown>) => boolean;
  categories?: Set<string>;
}

function fixture(seed: Row[] = [], preferences: Record<string, unknown> = {}, hooks: Hooks = {}) {
  const rows = seed.map((entry) => ({ ...entry }));
  const events: Array<Record<string, unknown>> = [];
  const ledgerRows: Array<Record<string, unknown>> = [];
  const categories = hooks.categories ?? new Set<string>();

  const snapshot = () => ({
    rows: rows.map((entry) => ({ ...entry })),
    events: events.map((entry) => ({ ...entry })),
    ledgerRows: ledgerRows.map((entry) => ({ ...entry })),
  });
  const restore = (state: ReturnType<typeof snapshot>) => {
    rows.splice(0, rows.length, ...state.rows);
    events.splice(0, events.length, ...state.events);
    ledgerRows.splice(0, ledgerRows.length, ...state.ledgerRows);
  };

  const tx = {
    $queryRaw: async (query: unknown) => {
      const { strings, values } = query as { strings: string[]; values: unknown[] };
      if (strings.join('?').includes('FROM categories')) {
        const [categoryId, userId] = values as [string, string];
        return categories.has(`${userId}:${categoryId}`) ? [{ id: categoryId }] : [];
      }
      // 提醒候选：窗口内、仍为 planned、且当前期次还没有事件。
      const [userId, limit] = values as [string, string];
      return rows
        .filter((entry) => entry.userId === userId && entry.status === 'planned' && entry.deletedAt === null
          && day(entry.plannedOn) <= limit
          && !events.some((event) => event['userId'] === userId
            && event['plannedExpenseId'] === entry.id
            && String(event['periodOn']) === day(entry.plannedOn)))
        .sort((left, right) => day(left.plannedOn).localeCompare(day(right.plannedOn))
          || (left.id < right.id ? -1 : 1))
        .map((entry) => ({ id: entry.id }));
    },
    plannedExpense: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((entry) => matches(entry, where)) ?? null,
      findUniqueOrThrow: async ({ where }: { where: Record<string, unknown> }) => {
        const found = rows.find((entry) => matches(entry, where));
        if (!found) throw new Error('missing');
        return found;
      },
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
        rows.filter((entry) => matches(entry, where))
          .sort((left, right) => day(left.plannedOn).localeCompare(day(right.plannedOn))
            || left.createdAt.getTime() - right.createdAt.getTime()
            || (left.id < right.id ? -1 : 1))
          .slice(0, take ?? 1000),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (rows.some((entry) => entry.id === data['id'] && entry.userId === data['userId'])) {
          throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        }
        const createdRow = {
          ...row(), ...data, status: 'planned' as const, convertedEntryId: null,
          convertedAt: null, canceledAt: null, createdAt: now, updatedAt: now,
        } as Row;
        rows.push(createdRow);
        return createdRow;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (hooks.failUpdate?.(where, data)) throw new Error('injected update failure');
        const targets = rows.filter((entry) => matches(entry, where));
        for (const target of targets) Object.assign(target, data, { updatedAt: now });
        return { count: targets.length };
      },
    },
    reminderPreference: { findUnique: async () => ({ ...DEFAULT_REMINDER_PREFERENCES, ...preferences }) },
    // #104：计划事件存在自己的表里，唯一键是 (userId, 计划 ID, 期次)。
    plannedExpenseReminderEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const duplicate = events.some((event) => event['userId'] === data['userId']
          && event['plannedExpenseId'] === data['plannedExpenseId']
          && String(event['periodOn']) === String(data['periodOn']));
        if (duplicate) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        events.push({ ...data, confirmedAt: null });
        return { id: data['id'] };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const keep = events.filter((event) => {
          if (where['userId'] !== undefined && event['userId'] !== where['userId']) return true;
          if (where['plannedExpenseId'] !== undefined
            && event['plannedExpenseId'] !== where['plannedExpenseId']) return true;
          if (where['confirmedAt'] === null && event['confirmedAt'] != null) return true;
          const periodFilter = where['periodOn'] as { not?: unknown } | undefined;
          if (periodFilter?.not !== undefined
            && String(event['periodOn']) === String(periodFilter.not)) return true;
          return false;
        });
        const removed = events.length - keep.length;
        events.splice(0, events.length, ...keep);
        return { count: removed };
      },
    },
  };

  const prisma = {
    // 真实事务回滚语义：回调抛错时把内存状态还原，验证「失败不留部分写入」。
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
      const state = snapshot();
      try {
        return await work(tx);
      } catch (error) {
        restore(state);
        throw error;
      }
    },
    ledgerEntry: { findUnique: async ({ where }: { where: { id: string } }) =>
      ledgerRows.find((entry) => entry['id'] === where.id) ?? null },
  };

  const sessions = {
    authorizeRead: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    authorizeWrite: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };

  const entry = {
    id: 'e'.repeat(32), amount: '299.00', direction: 'expense' as const, categoryId: null,
    scene: null, source: 'manual' as const, occurredOn: '2026-11-28', merchant: null, note: null,
    version: 1, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  let convertFailure: Error | null = null;
  const ledger = {
    create: jest.fn(async () => entry),
    // 转换走「复用调用方事务」：账目与计划终态同一次提交。
    createIn: jest.fn(async (_tx: LedgerTransactionScope, _identity: unknown, key: string) => {
      expect(key).toBe(`planned:${id}`);
      if (convertFailure !== null) {
        const failure = convertFailure;
        convertFailure = null;
        throw failure;
      }
      if (!ledgerRows.some((item) => item['id'] === entry.id)) {
        ledgerRows.push({
          id: entry.id, userId: identity.userId, amountMinor: 29_900n, direction: 'expense',
          categoryId: null, scene: null, source: 'manual', occurredOn: new Date('2026-11-28T00:00:00.000Z'),
          merchant: null, note: null, version: 1, createdAt: now, updatedAt: now,
        });
      }
      return entry as LedgerEntryResult;
    }),
  };

  const service = new PlannedExpensesService(
    prisma as unknown as PrismaService,
    sessions as unknown as SessionService,
    () => now,
    ledger as unknown as LedgerService,
  );

  return {
    service, rows, events, ledger, sessions, ledgerRows,
    failNextConvert: (error: Error) => { convertFailure = error; },
  };
}

const draft = {
  id, name: '手办', amountMinor: 29_900n, plannedOn: '2026-11-28', categoryId: null, note: null,
};
// 契约里的 `provided` 用请求体键名（amount），而接口字段是 amountMinor，这里显式对应。
const patch = (
  value: Omit<PlannedExpensePatch, 'provided'> & { provided?: PlannedExpensePatch['provided'] },
): PlannedExpensePatch => ({
  ...value,
  provided: value.provided ?? ([
    value.name !== undefined ? 'name' : null,
    value.amountMinor !== undefined ? 'amount' : null,
    value.plannedOn !== undefined ? 'plannedOn' : null,
    value.categoryId !== undefined ? 'categoryId' : null,
    value.note !== undefined ? 'note' : null,
  ].filter((field) => field !== null) as PlannedExpensePatch['provided']),
});
const conversion = (
  value: Omit<PlannedExpenseConversion, 'provided'> & { provided?: PlannedExpenseConversion['provided'] },
): PlannedExpenseConversion => ({
  ...value,
  provided: value.provided ?? ([
    value.amountMinor !== undefined ? 'amount' : null,
    value.occurredOn !== undefined ? 'occurredOn' : null,
    value.categoryId !== undefined ? 'categoryId' : null,
    value.note !== undefined ? 'note' : null,
  ].filter((field) => field !== null) as PlannedExpenseConversion['provided']),
});

describe('计划支出软删除', () => {
  test('删除计划立即取消并撤回未确认事件，重放创建和删除均不恢复列表或提醒', async () => {
    const { service, rows, events, ledgerRows } = fixture();
    const first = await service.create(identity, draft);
    expect(events).toHaveLength(1);
    const history = { userId: identity.userId, plannedExpenseId: id, confirmedAt: now, periodOn: '2026-11-01' };
    events.push(history);
    await expect(service.softDelete(other, id, 1)).rejects.toMatchObject({ status: 404 });
    expect(events).toHaveLength(2);
    for (const version of [1, 1, 2]) {
      await expect(service.softDelete(identity, id, version)).resolves.toEqual({ deleted: true, version: 2 });
    }
    await expect(service.softDelete(identity, id, 3)).rejects.toMatchObject({
      response: { code: 'PLANNED_EXPENSE_VERSION_CONFLICT' },
    });
    await expect(service.create(identity, draft)).resolves.toEqual({ ...first, replayed: true });
    await expect(service.list(identity)).resolves.toEqual({ items: [], nextCursor: null });
    await expect(service.evaluate(identity)).resolves.toMatchObject({ created: 0 });
    expect(events).toEqual([history]);
    expect(rows[0]).toMatchObject({ status: 'canceled', canceledAt: now, deletedAt: now, version: 2 });
    await expect(service.update(identity, id, patch({ version: 2, name: '修改' }))).rejects.toMatchObject({ status: 404 });
    await expect(service.cancel(identity, id, 1)).rejects.toMatchObject({ status: 404 });
    await expect(service.convert(identity, id, conversion({ version: 2 }))).rejects.toMatchObject({ status: 404 });
    expect(ledgerRows).toHaveLength(0);
  });

  test('已取消仅隐藏，保留取消时间，过期版本和版本溢出拒绝写入', async () => {
    const canceled = row({ status: 'canceled', canceledAt: new Date('2026-11-25'), version: 2 });
    const full = row({ id: 'b'.repeat(32), version: 2147483647 });
    const { service, rows } = fixture([canceled, full]);
    await expect(service.softDelete(identity, id, 1)).rejects.toMatchObject({ status: 409 });
    await expect(service.softDelete(identity, full.id, full.version)).rejects.toMatchObject({ status: 409 });
    expect(rows).toEqual([canceled, full]);
    await expect(service.softDelete(identity, id, 2)).resolves.toEqual({ deleted: true, version: 3 });
    expect(rows[0]).toEqual({ ...canceled, deletedAt: now, version: 3 });
    expect((await service.list(identity, { limit: 1 })).items.map((item) => item.id)).toEqual([full.id]);
  });

  test('已转换删除保留关联和原转换回执，不能重新入账', async () => {
    const { service, rows, ledgerRows, ledger } = fixture([row({ version: 5 })]);
    const request = conversion({ version: 5 });
    const first = await service.convert(identity, id, request);
    const before = { ...rows[0] };
    const entries = structuredClone(ledgerRows);
    await expect(service.softDelete(identity, id, 6)).resolves.toEqual({ deleted: true, version: 7 });
    expect(rows[0]).toEqual({ ...before, deletedAt: now, version: 7 });
    expect(ledger.createIn).toHaveBeenCalledTimes(1);
    expect(ledgerRows).toEqual(entries);
    await expect(service.convert(identity, id, request)).resolves.toEqual(first);
    await expect(service.convert(identity, id, conversion({ version: 7 })))
      .rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(ledgerRows).toEqual(entries);
  });
});

describe('计划支出服务', () => {
  test('登记后立刻按提醒窗口入队，并用计划 ID 与期次关联事件', async () => {
    const { service, events } = fixture();
    const result = await service.create(identity, draft);
    expect(result.replayed).toBe(false);
    expect(result.planned).toMatchObject({ name: '手办', amount: '299.00', plannedOn: '2026-11-28', version: 1 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      plannedExpenseId: id, periodOn: new Date('2026-11-28T00:00:00.000Z'), title: expect.stringContaining('手办'),
    });
    // 事件 ID 是 v8 表示：第 13 位固定 8，与 #101 的 v4、#103 的 v7 区分。
    expect(String(events[0]?.['id'])).toMatch(/^[0-9a-f]{12}8[0-9a-f]{19}$/);
  });

  test('同 ID 同请求重放返回首次创建快照，负载不同拒绝', async () => {
    const { service, rows } = fixture();
    const first = await service.create(identity, draft);
    // 先改一次，再重放创建：返回的仍是首次快照，而不是修改后的当前值。
    await service.update(identity, id, patch({ version: 1, amountMinor: 31_000n }));
    const replay = await service.create(identity, draft);
    expect(replay.replayed).toBe(true);
    expect(replay.planned).toEqual(first.planned);
    expect(rows[0]).toMatchObject({ amountMinor: 31_000n, version: 2 });
    await expect(service.create(identity, { ...draft, amountMinor: 1_000n }))
      .rejects.toMatchObject({ response: { code: ErrorCode.IDEMPOTENCY_CONFLICT } });
  });

  test('计划 ID 按账号唯一：另一个账号可以用同一个 ID', async () => {
    const { service, rows } = fixture();
    await service.create(identity, draft);
    // 同 ID 属于别人不该再触发幂等冲突，而是各自创建各自的计划。
    await expect(service.create(other, draft)).resolves.toMatchObject({ replayed: false });
    expect(rows.filter((entry) => entry.id === id)).toHaveLength(2);
    expect(new Set(rows.filter((entry) => entry.id === id).map((entry) => entry.userId)))
      .toEqual(new Set([identity.userId, other.userId]));
  });

  test('他人计划按不存在处理', async () => {
    const { service } = fixture([row({ userId: other.userId })]);
    await expect(service.update(identity, id, patch({ version: 1, name: '改' })))
      .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
  });

  test('改期换窗口：撤回旧期次并按新日期重新入队', async () => {
    const { service, events } = fixture();
    await service.create(identity, draft);
    const moved = await service.update(identity, id, patch({ version: 1, plannedOn: '2026-12-30' }));
    expect(moved.plannedOn).toBe('2026-12-30');
    expect(moved.version).toBe(2);
    // 新日期在 3 天窗口外，旧事件被撤回且不产生新事件。
    expect(events).toHaveLength(0);
  });

  test('只有最近一次实际修改可以重放，其余过期版本一律冲突', async () => {
    const { service } = fixture([row()]);
    const first = await service.update(identity, id, patch({ version: 1, name: '手办模型' }));
    expect(first.version).toBe(2);
    // 同请求重放：版本已推进到那次修改的结果，指纹一致 → 返回当前快照。
    expect((await service.update(identity, id, patch({ version: 1, name: '手办模型' }))).version).toBe(2);

    const second = await service.update(identity, id, patch({ version: 2, amountMinor: 30_000n }));
    expect(second.version).toBe(3);
    // 更早那次修改现在不能再重放，即使载荷完全一致。
    await expect(service.update(identity, id, patch({ version: 1, name: '手办模型' })))
      .rejects.toMatchObject({ response: { code: ErrorCode.PLANNED_EXPENSE_VERSION_CONFLICT } });
    // 最近一次的完全匹配请求仍可重放。
    expect((await service.update(identity, id, patch({ version: 2, amountMinor: 30_000n }))).version).toBe(3);
  });

  test('过期空 PATCH 返回版本冲突，当前版本的空操作不推进版本', async () => {
    const { service } = fixture([row({ version: 3 })]);
    await expect(service.update(identity, id, patch({ version: 1 })))
      .rejects.toMatchObject({ response: { code: ErrorCode.PLANNED_EXPENSE_VERSION_CONFLICT } });
    // 当前版本的空 PATCH：200 且版本不变（§2.2）。
    expect((await service.update(identity, id, patch({ version: 3 }))).version).toBe(3);
  });

  test('终态上的编辑返回状态冲突', async () => {
    for (const status of ['converted', 'canceled'] as const) {
      const { service } = fixture([row({ status, version: 2, convertedEntryId: 'e'.repeat(32) })]);
      await expect(service.update(identity, id, patch({ version: 2 }))).rejects.toMatchObject({
        response: { code: ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT },
      });
      await expect(service.update(identity, id, patch({ version: 2, name: '改名' }))).rejects.toMatchObject({
        response: { code: ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT },
      });
    }
  });

  test('取消释放额度并撤回提醒，重复取消幂等', async () => {
    const { service, events, rows } = fixture();
    await service.create(identity, draft);
    const canceled = await service.cancel(identity, id, 1);
    expect(canceled).toEqual({ canceled: true, version: 2 });
    expect(rows[0]!.status).toBe('canceled');
    expect(events).toHaveLength(0);
    await expect(service.cancel(identity, id, 1)).resolves.toEqual({ canceled: true, version: 2 });
  });

  test('已转换不能取消，已取消不能转换', async () => {
    const converted = fixture([row({ status: 'converted', version: 2, convertedEntryId: 'e'.repeat(32) })]);
    await expect(converted.service.cancel(identity, id, 2))
      .rejects.toMatchObject({ response: { code: ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT } });
    const canceled = fixture([row({ status: 'canceled', version: 2 })]);
    await expect(canceled.service.convert(identity, id, conversion({ version: 2 })))
      .rejects.toMatchObject({ response: { code: ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT } });
  });

  test('取消是终态：没有恢复入口', () => {
    const { service } = fixture([row({ status: 'canceled', version: 2 })]);
    expect('restore' in service).toBe(false);
  });

  test('转换在一次事务里写入账目并置为已转换，同载荷重放不重复记账', async () => {
    const { service, ledger, rows } = fixture([row()]);
    const result = await service.convert(identity, id, conversion({ version: 1, amountMinor: 31_000n }));
    expect(ledger.createIn).toHaveBeenCalledTimes(1);
    expect(ledger.create).not.toHaveBeenCalled();
    expect(result.entry?.id).toBe('e'.repeat(32));
    expect(rows[0]).toMatchObject({ status: 'converted', version: 2, convertedEntryId: 'e'.repeat(32) });

    // 同载荷重放：走账本内部键的原回执，不再新增账目。
    const replay = await service.convert(identity, id, conversion({ version: 1, amountMinor: 31_000n }));
    expect(replay.entry?.id).toBe(result.entry?.id);
    expect(replay.planned.status).toBe('converted');
    expect(ledger.createIn).toHaveBeenCalledTimes(2);
  });

  test('已转换后换载荷重放返回幂等冲突，不产生第二笔账目', async () => {
    const { service, ledger } = fixture([row()]);
    await service.convert(identity, id, conversion({ version: 1 }));
    await expect(service.convert(identity, id, conversion({ version: 1, amountMinor: 1_000n })))
      .rejects.toMatchObject({ response: { code: ErrorCode.IDEMPOTENCY_CONFLICT } });
    // 省略与显式清空的差异同样算异载荷。
    await expect(service.convert(identity, id, conversion({ version: 1, note: null })))
      .rejects.toMatchObject({ response: { code: ErrorCode.IDEMPOTENCY_CONFLICT } });
    expect(ledger.createIn).toHaveBeenCalledTimes(1);
  });

  test('账目无法安全重建时把 IDEMPOTENCY_RESULT_UNAVAILABLE 透出，不改写计划', async () => {
    const { service, rows, failNextConvert } = fixture([row()]);
    await service.convert(identity, id, conversion({ version: 1 }));
    const { LedgerProblem } = await import('../../src/ledger/ledger-problem.js');
    failNextConvert(new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE'));
    await expect(service.convert(identity, id, conversion({ version: 1 }))).rejects.toMatchObject({
      response: { code: ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE },
    });
    expect(rows[0]).toMatchObject({ status: 'converted', version: 2, convertedEntryId: 'e'.repeat(32) });
  });

  test('转换最后一步失败：整笔回滚，计划仍占用预算且版本不变', async () => {
    const { service, rows, ledgerRows } = fixture([row()], {}, {
      // 只让「置为已转换」这一步失败，模拟账目已写入后中断。
      failUpdate: (where, data) => data['status'] === 'converted',
    });
    await expect(service.convert(identity, id, conversion({ version: 1 }))).rejects.toThrow();
    expect(rows[0]).toMatchObject({ status: 'planned', version: 1, convertedEntryId: null });
    expect(ledgerRows).toHaveLength(0);
  });

  test('分类不可用时整笔回滚，不推进计划版本', async () => {
    const { service, rows } = fixture([row()], {}, { categories: new Set<string>() });
    await expect(service.convert(identity, id, conversion({
      version: 1, categoryId: 'c'.repeat(32),
    }))).rejects.toMatchObject({ response: { code: ErrorCode.CATEGORY_UNAVAILABLE } });
    expect(rows[0]).toMatchObject({ status: 'planned', version: 1 });
  });

  test('评估只纳入窗口内的计划，并撤回改期前的旧期次', async () => {
    const far = 'b'.repeat(32);
    const { service, events } = fixture([
      row({ id: far, plannedOn: new Date('2026-12-30T00:00:00.000Z'), createRequestHash: 'hash' }),
      row({ plannedOn: new Date('2026-11-27T00:00:00.000Z'), createRequestHash: 'hash' }),
    ]);
    // 先放入一条改期前的旧事件，评估应按当前计划日清掉它。
    events.push({
      id: 'stale', userId: identity.userId, plannedExpenseId: id,
      periodOn: new Date('2026-11-20T00:00:00.000Z'), title: '旧', detail: '旧', confirmedAt: null,
    });
    const result = await service.evaluate(identity);
    expect(result.created).toBe(1);
    expect(events.map((event) => event['plannedExpenseId'])).toEqual([id]);
    expect(events.some((event) => event['id'] === 'stale')).toBe(false);
  });

  test('已确认期次不占扫描额度：后面新到期的计划仍能入队', async () => {
    // 200 条仍在计划中、期次都已确认的历史计划，排序上都在新计划之前。
    const history: Row[] = Array.from({ length: 200 }, (_, index) => row({
      id: index.toString(16).padStart(32, '0'),
      plannedOn: new Date(Date.UTC(2026, 0, 1 + index)),
    }));
    const fresh = row({ id: 'f'.repeat(32), plannedOn: new Date('2026-11-27T00:00:00.000Z') });
    const { service, events } = fixture([...history, fresh]);
    for (const entry of history) {
      events.push({
        id: 'd'.repeat(32), userId: identity.userId, plannedExpenseId: entry.id,
        periodOn: entry.plannedOn, title: '历史', detail: '历史', confirmedAt: now,
      });
    }
    const result = await service.evaluate(identity);
    expect(result.created).toBe(1);
    const freshEvents = events.filter((event) => event['plannedExpenseId'] === fresh.id);
    expect(freshEvents).toHaveLength(1);
    expect(freshEvents[0]?.['confirmedAt']).toBeNull();
  });

  test('评估在偏好关闭时不产生事件', async () => {
    const { service, events } = fixture([row({ createRequestHash: 'hash' })],
      { plannedExpenseEnabled: false });
    const result = await service.evaluate(identity);
    expect(result.created).toBe(0);
    expect(events).toHaveLength(0);
  });

  test('提前量决定窗口边界：第 4 天不提醒，第 3 天提醒', async () => {
    const near = fixture([row({ plannedOn: new Date('2026-11-29T00:00:00.000Z'), createRequestHash: 'h' })]);
    expect((await near.service.evaluate(identity)).created).toBe(1);

    const far = fixture([row({ plannedOn: new Date('2026-11-30T00:00:00.000Z'), createRequestHash: 'h' })]);
    expect((await far.service.evaluate(identity)).created).toBe(0);
  });

  test('列表按复合键分页，nextCursor 能继续读到下一页', async () => {
    const seed = Array.from({ length: 5 }, (_, index) => row({
      id: index.toString(16).padStart(32, '0'),
      plannedOn: new Date(Date.UTC(2026, 10, 1 + index)),
    }));
    const { service } = fixture(seed);
    const first = await service.list(identity, { limit: 2 });
    expect(first.items.map((item) => item.plannedOn)).toEqual(['2026-11-01', '2026-11-02']);
    expect(first.nextCursor).not.toBeNull();
    const second = await service.list(identity, { limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.plannedOn)).toEqual(['2026-11-03', '2026-11-04']);
    const third = await service.list(identity, { limit: 2, cursor: second.nextCursor! });
    expect(third.items).toHaveLength(1);
    expect(third.nextCursor).toBeNull();
  });

  test('同一计划日的多天数据按创建时间与 ID 稳定分页', async () => {
    const sameDay = new Date('2026-11-28T00:00:00.000Z');
    const seed = ['1', '2', '3'].map((suffix) => row({
      id: suffix.repeat(32), plannedOn: sameDay,
    }));
    const { service } = fixture(seed);
    const first = await service.list(identity, { limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['1'.repeat(32), '2'.repeat(32)]);
    const second = await service.list(identity, { limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.id)).toEqual(['3'.repeat(32)]);
    expect(second.nextCursor).toBeNull();
  });
});
