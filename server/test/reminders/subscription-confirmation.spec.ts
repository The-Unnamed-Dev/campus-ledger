import type { SessionService } from '../../src/auth/session.service.js';
import type { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RemindersService } from '../../src/reminders/reminders.service.js';
import { formatSubscriptionDate, subscriptionDate } from '../../src/subscriptions/subscription-reminders.js';
import { createStore, type LegacyEventRow, type OccurrenceRow, type SubRow } from '../subscriptions/fake-store.js';

const userId = 'u'.repeat(32);
const identity = { userId, sessionId: 's' };
const legacyId = 'ab'.repeat(16);
const occurrenceId = 'e'.repeat(12) + '7' + 'f'.repeat(19);

const preferences = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true, plannedExpenseEnabled: true,
  customBudgetPercent: null, subscriptionLeadDays: 3, version: 1,
};

function subscription(overrides: Partial<SubRow> = {}): SubRow {
  return {
    id: 'a'.repeat(32), userId, name: '网易云音乐', amountMinor: 1500n, cycle: 'monthly',
    nextRenewalOn: subscriptionDate('2026-11-29'), renewalDay: 29, leadDays: null, note: null,
    enabled: true, version: 1, canceledAt: null, deletedAt: null, lastConfirmedOn: null, createRequestHash: null,
    createSnapshot: null, lastWriteVersion: null, lastWriteHash: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

function occurrence(overrides: Partial<OccurrenceRow> = {}): OccurrenceRow {
  return {
    id: occurrenceId, userId, subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-11-29'),
    title: '网易云音乐 将于 2026-11-29 续费', detail: '每期 15.00 元。',
    confirmedAt: null, createdAt: new Date('2026-11-26T00:00:00.000Z'), ...overrides,
  };
}

function legacyEvent(overrides: Partial<LegacyEventRow> = {}): LegacyEventRow {
  return {
    id: legacyId, userId, group: 'month_budget', sourceKeyHash: 'f'.repeat(64),
    title: '月预算达到 80%', detail: '本月累计支出已达到预算的 80%。', budgetPercent: 80,
    confirmedAt: null, createdAt: new Date('2026-11-25T00:00:00.000Z'), ...overrides,
  };
}

function harness({
  occurrences = [] as OccurrenceRow[], reminderEvents = [] as LegacyEventRow[], subs = [subscription()] as SubRow[],
} = {}) {
  const store = createStore({ subscriptions: subs, occurrences, reminderEvents, preferences });
  const prisma = {
    $transaction: async (work: (client: typeof store.tx) => Promise<unknown>) => work(store.tx),
  } as unknown as PrismaService;
  const sessions = {
    authorizeRead: async () => undefined, authorizeWrite: async () => undefined,
  } as unknown as SessionService;
  // 2026-12-02 10:00 Beijing time.
  const service = new RemindersService(
    prisma, sessions, () => new Date('2026-12-02T02:00:00.000Z'), {} as unknown as BudgetReadPrismaService,
  );
  return { service, ...store };
}

describe('待确认队列', () => {
  test('订阅续费事件与既有分组一起返回，逾期天数按当天计算', async () => {
    const { service } = harness({ occurrences: [occurrence()], reminderEvents: [legacyEvent()] });
    const result = await service.pending(identity);
    expect(result.groups.map((group) => group.group)).toEqual(['month_budget', 'subscription']);
    const items = result.groups.find((group) => group.group === 'subscription')!.items;
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(occurrenceId);
    expect(items[0]!.title).toContain('续费已逾期 3 天');
  });

  test('新表读取失败时既有分组仍可展示', async () => {
    const { service, failOccurrenceRead } = harness({ occurrences: [occurrence()], reminderEvents: [legacyEvent()] });
    failOccurrenceRead();
    const result = await service.pending(identity);
    expect(result.groups.map((group) => group.group)).toEqual(['month_budget']);
  });
});

describe('订阅确认', () => {
  test('已删除订阅即使仍标记启用，也不展示、推迟或确认残留事件，已确认 ID 仍可重放', async () => {
    const subs = [subscription({ deletedAt: new Date() })];
    const { service, occ } = harness({ subs, occurrences: [occurrence()] });
    expect((await service.pending(identity)).groups).toEqual([]);
    await service.defer(identity, 'subscription', '2026-11-26', [occurrenceId]);
    await expect(service.confirm(identity, 'subscription', [occurrenceId])).rejects.toMatchObject({ status: 404 });
    expect(occ[0]).toMatchObject({ confirmedAt: null, deferredDay: null });
    const confirmed = harness({ subs, occurrences: [occurrence({ confirmedAt: new Date() })] });
    await expect(confirmed.service.confirm(identity, 'subscription', [occurrenceId])).resolves.toEqual({ confirmed: true });
    expect(confirmed.subs[0]!.version).toBe(1);
  });

  test('确认后推进一个周期并递增版本', async () => {
    const { service, subs, occ } = harness({ occurrences: [occurrence()] });
    await expect(service.confirm(identity, 'subscription', [occurrenceId])).resolves.toEqual({ confirmed: true });
    expect(occ[0]!.confirmedAt).toBeInstanceOf(Date);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2026-12-29');
    expect(formatSubscriptionDate(subs[0]!.lastConfirmedOn!)).toBe('2026-11-29');
    expect(subs[0]!.version).toBe(2);
  });

  test('已确认的事件重放成功且不再推进', async () => {
    const { service, subs } = harness({
      occurrences: [occurrence({ confirmedAt: new Date('2026-11-29T02:00:00.000Z') })],
      subs: [subscription({ version: 2, nextRenewalOn: subscriptionDate('2026-12-29'),
        lastConfirmedOn: subscriptionDate('2026-11-29') })],
    });
    await expect(service.confirm(identity, 'subscription', [occurrenceId])).resolves.toEqual({ confirmed: true });
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2026-12-29');
    expect(subs[0]!.version).toBe(2);
  });

  test('批次里混入失效 ID 时整批拒绝且不确认任何条目', async () => {
    const { service, subs, occ, legacy } = harness({
      occurrences: [occurrence()], reminderEvents: [legacyEvent()],
    });
    await expect(service.confirm(identity, 'subscription', [occurrenceId, 'z'.repeat(32)]))
      .rejects.toMatchObject({ status: 404 });
    expect(occ[0]!.confirmedAt).toBeNull();
    expect(legacy[0]!.confirmedAt).toBeNull();
    expect(subs[0]!.version).toBe(1);
  });

  test('事件期次与订阅当前期次不一致时拒绝', async () => {
    const { service, occ } = harness({
      occurrences: [occurrence({ periodOn: subscriptionDate('2026-10-29') })],
    });
    await expect(service.confirm(identity, 'subscription', [occurrenceId])).rejects.toMatchObject({ status: 404 });
    expect(occ[0]!.confirmedAt).toBeNull();
  });

  test('新表不可读时，仅含旧条目的批次仍可独立确认', async () => {
    const { service, legacy, failOccurrenceRead } = harness({
      reminderEvents: [legacyEvent({ group: 'subscription', title: '旧订阅提醒' })],
    });
    failOccurrenceRead();
    await expect(service.confirm(identity, 'subscription', [legacyId])).resolves.toEqual({ confirmed: true });
    expect(legacy[0]!.confirmedAt).toBeInstanceOf(Date);
  });

  test('新表不可读时，混合批次整批失败且不确认旧条目', async () => {
    const { service, legacy, failOccurrenceRead } = harness({
      occurrences: [occurrence()], reminderEvents: [legacyEvent({ group: 'subscription' })],
    });
    failOccurrenceRead();
    await expect(service.confirm(identity, 'subscription', [legacyId, occurrenceId])).rejects.toThrow();
    expect(legacy[0]!.confirmedAt).toBeNull();
  });

  test('旧存储事件与新事件混合提交时同时生效', async () => {
    const { service, subs, occ, legacy } = harness({
      occurrences: [occurrence()], reminderEvents: [legacyEvent({ group: 'subscription', title: '旧订阅提醒' })],
    });
    await expect(service.confirm(identity, 'subscription', [occurrenceId, legacyId]))
      .resolves.toEqual({ confirmed: true });
    expect(legacy[0]!.confirmedAt).toBeInstanceOf(Date);
    expect(occ[0]!.confirmedAt).toBeInstanceOf(Date);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2026-12-29');
  });
});
