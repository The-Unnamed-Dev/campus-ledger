import type { SessionService } from '../../src/auth/session.service.js';
import type { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RemindersService } from '../../src/reminders/reminders.service.js';
import { createStore, matchesEvent, type LegacyEventRow } from '../subscriptions/fake-store.js';

const userId = 'u'.repeat(32);
const identity = { userId, sessionId: 's' };
const planId = 'a'.repeat(32);
const eventId = 'b'.repeat(12) + '8' + 'c'.repeat(19);
const legacyId = 'ab'.repeat(16);

const preferences = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: false,
  plannedExpenseEnabled: true, plannedExpenseLeadDays: 3, customBudgetPercent: null,
  subscriptionLeadDays: 3, version: 1,
};

interface PlannedEvent {
  id: string; userId: string; plannedExpenseId: string; periodOn: Date;
  title: string; detail: string; deferredDay?: string | null; confirmedAt: Date | null; createdAt: Date;
  plannedExpense: { id: string; name: string; amountMinor: bigint; plannedOn: Date; status: string; deletedAt: Date | null };
}

type LegacyEvent = Omit<LegacyEventRow, 'sourceKeyHash' | 'budgetPercent'>;
type WhereClause = Record<string, unknown>;

function matchesPlannedWhere(row: PlannedEvent, where: WhereClause): boolean {
  const plan = where['plannedExpense'] as { is?: { status?: string; deletedAt?: null } } | undefined;
  if (plan?.is?.deletedAt === null && row.plannedExpense.deletedAt !== null) return false;
  if (plan?.is?.status && row.plannedExpense.status !== plan.is.status) return false;
  return matchesEvent(row, where);
}

function harness({ planned = [], legacy = [], plannedReadable = true }: {
  planned?: PlannedEvent[]; legacy?: LegacyEvent[]; plannedReadable?: boolean;
} = {}) {
  const plannedRows = planned.map((row) => ({ deferredDay: null, ...row }));
  const { tx: shared, legacy: legacyRows } = createStore({
    preferences,
    reminderEvents: legacy.map((row) => ({ ...row, sourceKeyHash: row.id.repeat(2), budgetPercent: null })),
  });
  const unavailable = () => { throw new Error('planned store unavailable'); };

  const tx = {
    ...shared,
    plannedExpenseReminderEvent: {
      findMany: async ({ where }: { where: WhereClause }) => {
        if (!plannedReadable) unavailable();
        return plannedRows.filter((row) => matchesPlannedWhere(row, where));
      },
      updateMany: async ({ where, data }: { where: WhereClause; data: Record<string, unknown> }) => {
        if (!plannedReadable) unavailable();
        const targets = plannedRows.filter((row) => matchesPlannedWhere(row, where));
        for (const row of targets) Object.assign(row, data);
        return { count: targets.length };
      },
    },
  };

  const prisma = {
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const sessions = {
    authorizeRead: async () => undefined, authorizeWrite: async () => undefined,
  } as unknown as SessionService;

  const clock = { now: new Date('2026-11-28T02:00:00.000Z') };
  const service = new RemindersService(
    prisma, sessions, () => clock.now, {} as unknown as BudgetReadPrismaService,
  );
  return { service, clock, plannedRows, legacyRows };
}

function plannedEvent(overrides: Partial<PlannedEvent> = {}): PlannedEvent {
  return {
    id: eventId, userId, plannedExpenseId: planId, periodOn: new Date('2026-11-28T00:00:00.000Z'),
    // 入队当天的文案：隔天读出来必须重算，不能还写「今天」。
    title: '「手办」今天计划支出 ¥299.00', detail: '确认后仅结束本条提醒。',
    confirmedAt: null, createdAt: new Date('2026-11-28T00:00:00.000Z'),
    plannedExpense: {
      id: planId, name: '手办', amountMinor: 29_900n,
      plannedOn: new Date('2026-11-28T00:00:00.000Z'), status: 'planned', deletedAt: null,
    },
    ...overrides,
  };
}

describe('计划支出待确认队列', () => {
  test('计划已删时残留事件不展示、推迟或确认，已确认 ID 仍可重放', async () => {
    const event = plannedEvent();
    event.plannedExpense.deletedAt = new Date();
    const { service, plannedRows } = harness({ planned: [event] });
    expect((await service.pending(identity)).groups).toEqual([]);
    await service.defer(identity, 'planned_expense', '2026-11-28', [eventId]);
    await expect(service.confirm(identity, 'planned_expense', [eventId])).rejects.toMatchObject({ status: 404 });
    expect(plannedRows[0]).toMatchObject({ confirmedAt: null, deferredDay: null });
    const confirmed = harness({ planned: [{ ...event, confirmedAt: new Date() }] });
    await expect(confirmed.service.confirm(identity, 'planned_expense', [eventId])).resolves.toEqual({ confirmed: true });
  });

  test('跨北京时间午夜后按读取当天重算文案，事件 ID 保持不变', async () => {
    const { service, clock } = harness({ planned: [plannedEvent()] });

    const first = await service.pending(identity);
    const before = first.groups.find((group) => group.group === 'planned_expense')!.items;
    expect(before[0]!.title).toContain('今天');

    // 次日 10:00（北京时间）：同一条待确认事件应显示已逾期 1 天。
    clock.now = new Date('2026-11-29T02:00:00.000Z');
    const second = await service.pending(identity);
    const after = second.groups.find((group) => group.group === 'planned_expense')!.items;
    expect(after[0]!.id).toBe(before[0]!.id);
    expect(after[0]!.title).toContain('已逾期 1 天');
    expect(after[0]!.title).not.toContain('今天');
  });

  test('已确认期次不出现在待确认里', async () => {
    const { service } = harness({
      planned: [plannedEvent({ confirmedAt: new Date('2026-11-28T01:00:00.000Z') })],
    });
    const result = await service.pending(identity);
    expect(result.groups.find((group) => group.group === 'planned_expense')).toBeUndefined();
  });

  test('新表不可读时不把失效的旧批次变成 503，而是按 404 让客户端重读', async () => {
    const { service } = harness({ plannedReadable: false });
    await expect(service.confirm(identity, 'planned_expense', ['d'.repeat(32)]))
      .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
  });

  test('纯旧 ID 批次不依赖新表：新表不可读也能确认', async () => {
    const { service } = harness({
      plannedReadable: false,
      legacy: [{
        id: legacyId, userId, group: 'planned_expense', title: '旧格式提醒', detail: '旧',
        confirmedAt: null, createdAt: new Date('2026-11-27T00:00:00.000Z'),
      }],
    });
    await expect(service.confirm(identity, 'planned_expense', [legacyId]))
      .resolves.toEqual({ confirmed: true });
  });

  test('条目级推迟：关闭计划 A 不影响同日新计划 B，次日北京时间午夜恢复 A', async () => {
    const secondPlanId = 'f'.repeat(32);
    const secondEventId = '1'.repeat(12) + '8' + '2'.repeat(19);
    const { service, clock, plannedRows } = harness({
      planned: [
        plannedEvent(),
        plannedEvent({
          id: secondEventId,
          plannedExpenseId: secondPlanId,
          title: '「键盘」今天计划支出 ¥199.00',
          createdAt: new Date('2026-11-28T01:00:00.000Z'),
          plannedExpense: {
            id: secondPlanId, name: '键盘', amountMinor: 19_900n,
            plannedOn: new Date('2026-11-28T00:00:00.000Z'), status: 'planned', deletedAt: null,
          },
        }),
      ],
    });

    await expect(service.defer(identity, 'planned_expense', '2026-11-28', [eventId]))
      .resolves.toEqual({ businessDay: '2026-11-28' });
    expect(plannedRows[0]!.deferredDay).toBe('2026-11-28');
    expect(plannedRows[1]!.deferredDay).toBeNull();

    const sameDay = await service.pending(identity);
    const sameDayItems = sameDay.groups.find((group) => group.group === 'planned_expense')!.items;
    expect(sameDayItems.map((item) => item.id)).toEqual([secondEventId]);

    // 跨过北京时间午夜（11-28 16:00Z = 11-29 00:00+08:00）：未确认的 A 恢复显示。
    clock.now = new Date('2026-11-28T16:00:00.000Z');
    const nextDay = await service.pending(identity);
    const nextDayItems = nextDay.groups.find((group) => group.group === 'planned_expense')!.items;
    expect(nextDayItems.map((item) => item.id)).toEqual([eventId, secondEventId]);

    // 跨午夜重放前一天的关闭请求不得压制新的一天。
    await expect(service.defer(identity, 'planned_expense', '2026-11-28', [secondEventId]))
      .resolves.toEqual({ businessDay: '2026-11-28' });
    const afterStaleDefer = await service.pending(identity);
    expect(afterStaleDefer.groups.find((group) => group.group === 'planned_expense')!.items.map((item) => item.id))
      .toEqual([eventId, secondEventId]);
  });

  test('条目级推迟忽略已撤回/不存在或已确认 ID，纯旧 ID 批次在计划新表不可读时仍可推迟', async () => {
    const confirmedAt = new Date('2026-11-28T01:00:00.000Z');
    const { service, plannedRows } = harness({
      planned: [plannedEvent({ confirmedAt })],
    });
    await expect(service.defer(identity, 'planned_expense', '2026-11-28', [eventId, '9'.repeat(32)]))
      .resolves.toEqual({ businessDay: '2026-11-28' });
    expect(plannedRows[0]!.deferredDay).toBeNull();
    expect(plannedRows[0]!.confirmedAt).toEqual(confirmedAt);

    const legacyHarness = harness({
      plannedReadable: false,
      legacy: [{
        id: legacyId, userId, group: 'planned_expense', title: '旧格式提醒', detail: '旧',
        confirmedAt: null, createdAt: new Date('2026-11-27T00:00:00.000Z'),
      }],
    });
    await expect(legacyHarness.service.defer(identity, 'planned_expense', '2026-11-28', [legacyId]))
      .resolves.toEqual({ businessDay: '2026-11-28' });
    expect(legacyHarness.legacyRows[0]!.deferredDay).toBe('2026-11-28');
    expect((await legacyHarness.service.pending(identity)).groups).toEqual([]);

    // 另一设备已确认该旧事件。延迟送达的推迟不应写历史，也不应依赖期次表。
    await legacyHarness.service.confirm(identity, 'planned_expense', [legacyId]);
    legacyHarness.clock.now = new Date('2026-11-28T16:00:00.000Z');
    await expect(legacyHarness.service.defer(identity, 'planned_expense', '2026-11-29', [legacyId]))
      .resolves.toEqual({ businessDay: '2026-11-29' });
    expect(legacyHarness.legacyRows[0]!.deferredDay).toBe('2026-11-28');
  });
});
