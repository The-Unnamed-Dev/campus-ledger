import type { SessionService } from '../../src/auth/session.service.js';
import type { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RemindersService } from '../../src/reminders/reminders.service.js';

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
  title: string; detail: string; confirmedAt: Date | null; createdAt: Date;
  plannedExpense: { id: string; name: string; amountMinor: bigint; plannedOn: Date; status: string };
}

interface LegacyEvent {
  id: string; userId: string; group: string; title: string; detail: string;
  confirmedAt: Date | null; createdAt: Date;
}

function harness({ planned = [], legacy = [], plannedReadable = true }: {
  planned?: PlannedEvent[]; legacy?: LegacyEvent[]; plannedReadable?: boolean;
} = {}) {
  const plannedRows = planned.map((row) => ({ ...row }));
  const legacyRows = legacy.map((row) => ({ ...row }));

  const unavailable = () => { throw new Error('planned store unavailable'); };

  const tx = {
    reminderPreference: { findUnique: async () => preferences },
    reminderDeferral: { findMany: async () => [] },
    reminderEvent: {
      findMany: async ({ where }: { where: { id?: { in?: string[] } } }) => {
        const ids = where.id?.in;
        return legacyRows
          .filter((row) => row.userId === userId && (ids === undefined || ids.includes(row.id)))
          .map(({ id, confirmedAt }) => ({ id, confirmedAt }));
      },
      updateMany: async ({ where, data }: { where: { id: { in: string[] } }; data: { confirmedAt: Date } }) => {
        const targets = legacyRows.filter((row) => where.id.in.includes(row.id) && row.confirmedAt === null);
        for (const row of targets) row.confirmedAt = data.confirmedAt;
        return { count: targets.length };
      },
    },
    subscriptionReminderEvent: { findMany: async () => [] },
    plannedExpenseReminderEvent: {
      findMany: async () => {
        if (!plannedReadable) unavailable();
        return plannedRows
          .filter((row) => row.confirmedAt === null && row.plannedExpense.status === 'planned')
          .map((row) => ({
            id: row.id, title: row.title, detail: row.detail, createdAt: row.createdAt,
            plannedExpense: row.plannedExpense,
          }));
      },
      updateMany: async () => {
        if (!plannedReadable) unavailable();
        return { count: 0 };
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
      plannedOn: new Date('2026-11-28T00:00:00.000Z'), status: 'planned',
    },
    ...overrides,
  };
}

describe('计划支出待确认队列', () => {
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
});
