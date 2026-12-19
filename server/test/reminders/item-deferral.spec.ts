import type { SessionService } from '../../src/auth/session.service.js';
import type { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RemindersService } from '../../src/reminders/reminders.service.js';
import { subscriptionDate } from '../../src/subscriptions/subscription-reminders.js';
import { createStore, type LegacyEventRow, type OccurrenceRow, type SubRow } from '../subscriptions/fake-store.js';

const ownerId = 'u'.repeat(32);
const peerId = 'p'.repeat(32);
const owner = { userId: ownerId, sessionId: 's-owner' };
const peer = { userId: peerId, sessionId: 's-peer' };

const subAId = 'a'.repeat(32);
const subBId = 'b'.repeat(32);
const occAId = '1'.repeat(12) + '7' + 'a'.repeat(19);
const occBId = '2'.repeat(12) + '7' + 'b'.repeat(19);
const week80Id = 'c'.repeat(32);
const week100Id = 'd'.repeat(32);
const month80Id = 'e'.repeat(32);
const peerWeekId = 'f'.repeat(32);

const preferences = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true, plannedExpenseEnabled: false,
  customBudgetPercent: null, subscriptionLeadDays: 3, plannedExpenseLeadDays: 3, version: 1,
};

function makeSubscription(id: string, name: string): SubRow {
  return {
    id, userId: ownerId, name, amountMinor: 1500n, cycle: 'monthly',
    nextRenewalOn: subscriptionDate('2026-12-03'), renewalDay: 3, leadDays: null, note: null,
    enabled: true, version: 1, canceledAt: null, deletedAt: null, lastConfirmedOn: null, createRequestHash: null,
    createSnapshot: null, lastWriteVersion: null, lastWriteHash: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  };
}

function makeOccurrence(id: string, subscriptionId: string, name: string): OccurrenceRow {
  return {
    id, userId: ownerId, subscriptionId, periodOn: subscriptionDate('2026-12-03'),
    title: `${name} 将于 2026-12-03 续费`, detail: '每期 15.00 元。',
    deferredDay: null, confirmedAt: null, createdAt: new Date('2026-12-01T00:00:00.000Z'),
  };
}

function makeBudgetEvent(
  id: string,
  userId: string,
  group: 'week_budget' | 'month_budget',
  budgetPercent: number,
  createdAt: Date,
): LegacyEventRow {
  return {
    id, userId, group, sourceKeyHash: id.repeat(2),
    title: `${group === 'week_budget' ? '周' : '月'}预算达到 ${budgetPercent}%`,
    detail: '累计支出已达阈值', budgetPercent,
    deferredDay: null, confirmedAt: null, createdAt,
  };
}

function harness({
  occurrences = [] as OccurrenceRow[],
  reminderEvents = [] as LegacyEventRow[],
  subs = [] as SubRow[],
} = {}) {
  const store = createStore({ subscriptions: subs, occurrences, reminderEvents, preferences });
  const prisma = {
    $transaction: async (work: (client: typeof store.tx) => Promise<unknown>) => work(store.tx),
  } as unknown as PrismaService;
  const sessions = {
    authorizeRead: async () => undefined, authorizeWrite: async () => undefined,
  } as unknown as SessionService;
  // 北京时间 2026-12-01 12:00。
  const clock = { now: new Date('2026-12-01T04:00:00.000Z') };
  const service = new RemindersService(
    prisma, sessions, () => clock.now, {} as unknown as BudgetReadPrismaService,
  );
  return { service, clock, ...store };
}

describe('提醒条目级推迟与兼容', () => {
  test('周预算 80% 推迟后，同日新增 100% 仍可见；跨北京午夜恢复 80%', async () => {
    const { service, clock, legacy } = harness({
      reminderEvents: [
        makeBudgetEvent(week80Id, ownerId, 'week_budget', 80, new Date('2026-12-01T01:00:00.000Z')),
        makeBudgetEvent(month80Id, ownerId, 'month_budget', 80, new Date('2026-12-01T01:00:00.000Z')),
      ],
    });

    await expect(service.defer(owner, 'week_budget', '2026-12-01', [week80Id]))
      .resolves.toEqual({ businessDay: '2026-12-01' });

    // 同日触发 100% 阈值进入队列。
    legacy.push(makeBudgetEvent(week100Id, ownerId, 'week_budget', 100, new Date('2026-12-01T05:00:00.000Z')));
    const sameDay = await service.pending(owner);
    expect(sameDay.groups.find((entry) => entry.group === 'week_budget')?.items.map((item) => item.id))
      .toEqual([week100Id]);
    expect(sameDay.groups.find((entry) => entry.group === 'month_budget')?.items.map((item) => item.id))
      .toEqual([month80Id]);

    // 跨北京午夜：未确认的 80% 恢复显示。
    clock.now = new Date('2026-12-01T16:00:00.000Z');
    const nextDay = await service.pending(owner);
    expect(nextDay.groups.find((entry) => entry.group === 'week_budget')?.items.map((item) => item.id))
      .toEqual([week80Id, week100Id]);
  });

  test('月预算同日分次推迟保留两批记录，旧请求不覆盖次日推迟，确认后不再恢复', async () => {
    const month100Id = '9'.repeat(32);
    const { service, clock, legacy, deferrals } = harness({
      reminderEvents: [
        makeBudgetEvent(month80Id, ownerId, 'month_budget', 80, new Date('2026-12-01T01:00:00.000Z')),
        makeBudgetEvent(month100Id, ownerId, 'month_budget', 100, new Date('2026-12-01T02:00:00.000Z')),
      ],
    });
    await service.defer(owner, 'month_budget', '2026-12-01', [month80Id]);
    expect((await service.pending(owner)).groups[0]!.items.map(({ id }) => id)).toEqual([month100Id]);
    await service.defer(owner, 'month_budget', '2026-12-01', [month100Id]);
    expect((await service.pending(owner)).groups).toEqual([]);
    expect(deferrals).toEqual([]);
    await service.confirm(owner, 'month_budget', [month100Id]);
    clock.now = new Date('2026-12-01T16:00:00.000Z');
    expect((await service.pending(owner)).groups[0]!.items.map(({ id }) => id)).toEqual([month80Id]);
    await service.defer(owner, 'month_budget', '2026-12-02', [month80Id, month100Id]);
    await service.defer(owner, 'month_budget', '2026-12-01', [month80Id]);
    expect(legacy.map(({ deferredDay }) => deferredDay)).toEqual(['2026-12-02', '2026-12-01']);
    expect((await service.pending(owner)).groups).toEqual([]);
  });

  test('订阅 A 推迟后，同日新增订阅 B 正常展示，次日 A 恢复', async () => {
    const { service, clock, occ, subs } = harness({
      subs: [makeSubscription(subAId, '视频会员')],
      occurrences: [makeOccurrence(occAId, subAId, '视频会员')],
    });

    await expect(service.defer(owner, 'subscription', '2026-12-01', [occAId]))
      .resolves.toEqual({ businessDay: '2026-12-01' });
    expect((await service.pending(owner)).groups).toEqual([]);

    // 同日新增另一条订阅 B。
    subs.push(makeSubscription(subBId, '音乐会员'));
    occ.push({
      ...makeOccurrence(occBId, subBId, '音乐会员'),
      createdAt: new Date('2026-12-01T05:00:00.000Z'),
    });
    const sameDay = await service.pending(owner);
    expect(sameDay.groups.map((entry) => entry.group)).toEqual(['subscription']);
    expect(sameDay.groups[0]!.items.map((item) => item.id)).toEqual([occBId]);

    // 次日未确认的 A 恢复。
    clock.now = new Date('2026-12-01T16:00:00.000Z');
    const nextDay = await service.pending(owner);
    expect(nextDay.groups[0]!.items.map((item) => item.id)).toEqual([occAId, occBId]);
  });

  test('跨分组与跨账号条目推迟无副作用；旧客户端无 ids 仍整组推迟', async () => {
    const { service, legacy, deferrals } = harness({
      reminderEvents: [
        makeBudgetEvent(week80Id, ownerId, 'week_budget', 80, new Date('2026-12-01T01:00:00.000Z')),
        makeBudgetEvent(peerWeekId, peerId, 'week_budget', 80, new Date('2026-12-01T01:00:00.000Z')),
      ],
    });

    // 错传分组或跨账号推迟均不得影响原条目。
    await service.defer(owner, 'month_budget', '2026-12-01', [week80Id]);
    await service.defer(peer, 'week_budget', '2026-12-01', [week80Id]);
    expect(legacy[0]!.deferredDay).toBeNull();
    expect(deferrals).toHaveLength(0);

    // 未来日期拒绝；过去日期静默 no-op。
    await expect(service.defer(owner, 'week_budget', '2026-12-02', [week80Id])).rejects.toMatchObject({ status: 400 });
    await expect(service.defer(owner, 'week_budget', '2026-11-30', [week80Id]))
      .resolves.toEqual({ businessDay: '2026-11-30' });
    expect(legacy[0]!.deferredDay).toBeNull();

    // 旧客户端不传 ids 时走 reminderDeferral 整组屏蔽。
    await service.defer(owner, 'week_budget', '2026-12-01');
    expect(deferrals).toEqual([{ userId: ownerId, group: 'week_budget', businessDay: '2026-12-01' }]);
    legacy.push(makeBudgetEvent(week100Id, ownerId, 'week_budget', 100, new Date('2026-12-01T05:00:00.000Z')));
    expect((await service.pending(owner)).groups).toEqual([]);
    // 他人账号不受影响。
    expect((await service.pending(peer)).groups[0]!.items.map((item) => item.id)).toEqual([peerWeekId]);
  });
});
