import { ConflictException, HttpException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { currentBudgetCycles, type BudgetCycle } from '../budgets/budget-input.js';
import { budgetPeriodKey, presentProgress, readSpentMinor } from '../budgets/budget-progress.js';
import { BudgetReadPrismaService } from '../budgets/budget-read-prisma.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { ReminderGroup } from '../generated/prisma/enums.js';
import { businessDateAt } from '../ledger/business-date.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  PLANNED_EXPENSE_DEFAULT_LEAD_DAYS, plannedExpenseOccurrence, shiftBusinessDay,
} from '../planned-expenses/planned-expense-reminders.js';
import { enqueueReminder, isBudgetGroup } from './reminder-queue.js';
import {
  advanceConfirmedOccurrences, formatSubscriptionDate, revokeInheritedOutsideWindow,
  subscriptionReminderText,
} from '../subscriptions/subscription-reminders.js';
import {
  DEFAULT_REMINDER_PREFERENCES, REMINDER_GROUPS, enabledBudgetPercentages, invalidReminder,
  type ReminderPreferenceInput, type ReminderPreferences,
} from './reminder-input.js';

export const REMINDER_CLOCK = Symbol('REMINDER_CLOCK');

const preferenceSelect = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true,
  plannedExpenseEnabled: true, plannedExpenseLeadDays: true,
  customBudgetPercent: true, subscriptionLeadDays: true, version: true,
} as const;

function enabled(group: ReminderGroup, preferences: ReminderPreferences): boolean {
  if (isBudgetGroup(group)) return preferences.budgetEnabled;
  return group === 'subscription' ? preferences.subscriptionEnabled : preferences.plannedExpenseEnabled;
}

type ReminderProducerInput = {
  userId: string;
  group: ReminderGroup;
  sourceKey: string;
  title: string;
  detail: string;
  budgetPercent?: number;
  plannedExpenseId?: string;
};

type BudgetAlertCandidate = { cycle: BudgetCycle; version: number; reached: number[] };

@Injectable()
export class RemindersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    @Inject(REMINDER_CLOCK) private readonly now: () => Date,
    private readonly budgetReads: BudgetReadPrismaService,
  ) {}

  private async authorized<T>(identity: Identity, write: boolean, operation: (tx: Prisma.TransactionClient) => Promise<T>,
    client: PrismaClient = this.prisma) {
    try {
      return await client.$transaction(async (tx) => {
        if (write) await this.sessions.authorizeWrite(tx, identity);
        else await this.sessions.authorizeRead(tx, identity);
        return operation(tx);
      }, { isolationLevel: write ? 'ReadCommitted' : 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException();
    }
  }

  private async read(tx: Prisma.TransactionClient, userId: string): Promise<ReminderPreferences> {
    return await tx.reminderPreference.findUnique({ where: { userId }, select: preferenceSelect }) ??
      { ...DEFAULT_REMINDER_PREFERENCES };
  }

  preferences(identity: Identity) {
    return this.authorized(identity, false, (tx) => this.read(tx, identity.userId));
  }

  dailyLedgerStatus(identity: Identity) {
    return this.authorized(identity, false, async (tx) => {
      // 创建审计与账目共同提交，删除账目后仍保留。重放只读原回执。
      const latest = await tx.ledgerAudit.findFirst({
        where: { userId: identity.userId, operation: 'create', source: { in: ['manual', 'installment', 'wechat'] } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      return { lastRecordedAt: latest?.createdAt.toISOString() ?? null };
    }, this.budgetReads);
  }

  async evaluateBudgetAlerts(identity: Identity) {
    const { userId } = identity;
    const cycles = currentBudgetCycles(this.now());
    const candidates = await this.authorized(identity, false, async (tx) => {
      const preferences = await this.read(tx, userId);
      const reachedCycles: BudgetAlertCandidate[] = [];
      if (!preferences.budgetEnabled) return reachedCycles;
      const percentages = enabledBudgetPercentages(preferences);
      for (const cycle of cycles) {
        const key = budgetPeriodKey(userId, cycle);
        const budget = await tx.budget.findUnique({ where: { userId_period_startOn: key } });
        if (!budget || budget.amountMinor === 0n) continue;
        // 阈值告警只按真实支出：不传计划金额，presentProgress 就不会带上 allocation。
        const { ratioBps } = presentProgress(budget.amountMinor, await readSpentMinor(tx, userId, cycle));
        const reached = percentages.filter((percent) => ratioBps !== null && ratioBps >= percent * 100);
        if (reached.length) reachedCycles.push({ cycle, version: budget.version, reached });
      }
      return reachedCycles;
    }, this.budgetReads);

    if (candidates.length) {
      // 聚合结束后再取写锁，避免慢查询阻塞同账号的记账、预算设置或登出。
      await this.authorized(identity, true, async (tx) => {
        const preferences = await this.read(tx, userId);
        if (!preferences.budgetEnabled) return;
        const enabledPercentages = enabledBudgetPercentages(preferences);
        for (const { cycle, version, reached } of candidates) {
          const key = budgetPeriodKey(userId, cycle);
          const budget = await tx.budget.findUnique({ where: { userId_period_startOn: key }, select: { version: true } });
          if (budget?.version !== version) continue;
          const group = cycle.period === 'week' ? 'week_budget' : 'month_budget';
          const label = cycle.period === 'week' ? '周预算' : '月预算';
          for (const budgetPercent of reached) {
            if (!enabledPercentages.includes(budgetPercent)) continue;
            await this.enqueue({
              userId, group, sourceKey: `budget:${cycle.start}:${budgetPercent}`, budgetPercent,
              title: `${label}达到 ${budgetPercent}%`,
              detail: `从 ${cycle.start} 开始的预算周期内，累计支出已达到预算的 ${budgetPercent}%。`,
            }, tx);
          }
        }
      });
    }
    return { evaluated: true };
  }

  savePreferences(identity: Identity, input: ReminderPreferenceInput) {
    return this.authorized(identity, true, async (tx) => {
      const userId = identity.userId;
      const current = await this.read(tx, userId);
      const { version: expectedVersion, subscriptionLeadDays, plannedExpenseLeadDays, ...rest } = input;
      // 省略的字段保留现值：#103 与 #104 各自新增的提前量都不该被不认识它的旧客户端写回默认值。
      const next: ReminderPreferences = { ...current, ...rest };
      if (subscriptionLeadDays !== undefined) next.subscriptionLeadDays = subscriptionLeadDays;
      if (plannedExpenseLeadDays !== undefined) next.plannedExpenseLeadDays = plannedExpenseLeadDays;
      // A replay of an already applied value has no side effect. A stale, different write
      // must not undo a later change made on another device.
      if ((Object.keys(next) as Array<keyof ReminderPreferences>)
        .every((key) => key === 'version' || next[key] === current[key])) return current;
      if (expectedVersion !== current.version || current.version === 2147483647) {
        throw new ConflictException({
          code: ErrorCode.REMINDER_PREFERENCE_CONFLICT, message: '提醒设置已在其他地方更新，请重新读取',
        });
      }
      const data = { ...next, version: current.version + 1 };
      const saved = await tx.reminderPreference.upsert({
        where: { userId }, create: { userId, ...data }, update: data, select: preferenceSelect,
      });
      // Shortening the default withdraws the occurrences that inherited it, in this transaction.
      if (subscriptionLeadDays !== undefined && subscriptionLeadDays !== current.subscriptionLeadDays) {
        await revokeInheritedOutsideWindow(tx, {
          userId, today: businessDateAt(this.now()), leadDays: subscriptionLeadDays,
        });
      }
      // #104 Spec 13 §6.3：缩短计划支出提前量后，落在新窗口外的未确认事件在同一事务里撤回。
      if (plannedExpenseLeadDays !== undefined && plannedExpenseLeadDays !== current.plannedExpenseLeadDays) {
        const today = businessDateAt(this.now());
        const leadDays = plannedExpenseLeadDays ?? PLANNED_EXPENSE_DEFAULT_LEAD_DAYS;
        const limit = shiftBusinessDay(today, leadDays);
        await tx.plannedExpenseReminderEvent.deleteMany({
          where: {
            userId, confirmedAt: null,
            plannedExpense: { is: { plannedOn: { gt: new Date(`${limit}T00:00:00.000Z`) } } },
          },
        });
      }
      return saved;
    });
  }

  pending(identity: Identity) {
    return this.authorized(identity, false, async (tx) => {
      const userId = identity.userId;
      const day = businessDateAt(this.now());
      const preferences = await this.read(tx, userId);
      const deferred = await tx.reminderDeferral.findMany({
        where: { userId, businessDay: { gte: day } }, select: { group: true },
      });
      const groups = REMINDER_GROUPS.filter((group) =>
        enabled(group, preferences) && !deferred.some((deferral) => deferral.group === group));
      if (!groups.length) return { groups: [] };

      const notDeferredToday = { OR: [{ deferredDay: null }, { deferredDay: { lt: day } }] };

      const events = await tx.reminderEvent.findMany({
        where: {
          userId, confirmedAt: null,
          AND: [
            notDeferredToday,
            {
              OR: groups.map((group) => isBudgetGroup(group)
                ? { group, OR: [{ budgetPercent: null }, { budgetPercent: { in: enabledBudgetPercentages(preferences) } }] }
                : { group }),
            },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, group: true, title: true, detail: true, createdAt: true },
      });

      // Renewal occurrences live in their own table. A failure reading them must not hide
      // the groups that #101 already serves.
      let occurrences: { id: string; title: string; detail: string; createdAt: Date }[] = [];
      if (groups.includes('subscription')) {
        try {
          const rows = await tx.subscriptionReminderEvent.findMany({
            where: {
              userId, confirmedAt: null, ...notDeferredToday, subscription: { is: { enabled: true, deletedAt: null } },
            },
            select: {
              id: true, periodOn: true, createdAt: true,
              subscription: { select: { name: true, amountMinor: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
          occurrences = rows.map((row) => ({
            id: row.id,
            createdAt: row.createdAt,
            ...subscriptionReminderText(row.subscription, formatSubscriptionDate(row.periodOn), day),
          }));
        } catch {
          occurrences = [];
        }
      }

      // #104：计划支出的事件也在自己的表里，读取失败同样不能拖垮其它分组。
      // 文案按**读取时**的业务日重算，否则跨过北京时间午夜后仍会显示「今天」（§6.1）。
      let plannedOccurrences: { id: string; title: string; detail: string; createdAt: Date }[] = [];
      if (groups.includes('planned_expense')) {
        try {
          const rows = await tx.plannedExpenseReminderEvent.findMany({
            where: {
              userId, confirmedAt: null, ...notDeferredToday, plannedExpense: { is: { status: 'planned', deletedAt: null } },
            },
            select: {
              id: true, title: true, detail: true, createdAt: true,
              plannedExpense: { select: { id: true, name: true, amountMinor: true, plannedOn: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
          plannedOccurrences = rows.map((row) => {
            // 事件 ID 保持不变，只有展示文案跟当天走；算不出（已出窗口）时保留入队时的文案。
            const occurrence = plannedExpenseOccurrence({
              id: row.plannedExpense.id,
              name: row.plannedExpense.name,
              amountMinor: row.plannedExpense.amountMinor,
              plannedOn: row.plannedExpense.plannedOn.toISOString().slice(0, 10),
            }, day, preferences.plannedExpenseLeadDays);
            return {
              id: row.id,
              createdAt: row.createdAt,
              title: occurrence?.title ?? row.title,
              detail: occurrence?.detail ?? row.detail,
            };
          });
        } catch {
          plannedOccurrences = [];
        }
      }

      return {
        groups: groups.map((group) => ({
          group,
          items: [
            ...events.filter((event) => event.group === group),
            ...(group === 'subscription' ? occurrences : []),
            ...(group === 'planned_expense' ? plannedOccurrences : []),
          ].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime()
            || (left.id < right.id ? -1 : 1))
            .map(({ id, title, detail }) => ({ id, title, detail })),
        })).filter(({ items }) => items.length),
      };
    });
  }

  confirm(identity: Identity, group: ReminderGroup, ids: string[]) {
    const now = this.now();
    return this.authorized(identity, true, async (tx) => {
      const userId = identity.userId;
      const unique = [...new Set(ids)];
      if (group !== 'subscription' && group !== 'planned_expense') {
        const events = await tx.reminderEvent.findMany({
          where: { userId, group, id: { in: unique } }, select: { id: true },
        });
        if (events.length !== unique.length) throw new AuthProblem('NOT_FOUND');
        await tx.reminderEvent.updateMany({
          where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
        });
        return { confirmed: true };
      }

      // A batch may carry #101 ids and occurrence ids from the group's own table; validate all
      // of them first so one stale id rejects the whole batch without confirming anything.
      const legacy = await tx.reminderEvent.findMany({
        where: { userId, group, id: { in: unique } }, select: { id: true, confirmedAt: true },
      });
      // Purely legacy batch: confirm it without touching the occurrence table, so an unreadable
      // occurrence store cannot block the entries that #101 already serves.
      if (legacy.length === unique.length) {
        await tx.reminderEvent.updateMany({
          where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
        });
        return { confirmed: true };
      }
      if (group === 'planned_expense') {
        // #104：计划事件只结束提醒，不推进任何日期；仍要确认的必须与计划当前状态一致，
        // 撤回后的旧快照、已转换的计划期次都不能确认，整批 404。
        let planned: Array<{
          id: string; confirmedAt: Date | null; periodOn: Date;
          plannedExpense: { plannedOn: Date; status: string; deletedAt: Date | null };
        }>;
        try {
          planned = await tx.plannedExpenseReminderEvent.findMany({
            where: { userId, id: { in: unique } },
            select: {
              id: true, confirmedAt: true, periodOn: true,
              plannedExpense: { select: { plannedOn: true, status: true, deletedAt: true } },
            },
          });
        } catch {
          // 新表读不到（缺授权等）时不能让整批从 404 变成 503：客户端会因此认为
          // 快照刷新整条链路坏了。没有匹配到的旧 ID 就是失效快照，按 404 丢弃并重读。
          throw new AuthProblem('NOT_FOUND');
        }
        const resolved = new Set([...legacy.map((row) => row.id), ...planned.map((row) => row.id)]);
        if (resolved.size !== unique.length) throw new AuthProblem('NOT_FOUND');
        const pendingPlanned = planned.filter((row) => row.confirmedAt === null);
        if (pendingPlanned.some((row) => row.plannedExpense.deletedAt !== null || row.plannedExpense.status !== 'planned'
          || formatSubscriptionDate(row.plannedExpense.plannedOn) !== formatSubscriptionDate(row.periodOn))) {
          throw new AuthProblem('NOT_FOUND');
        }
        await tx.reminderEvent.updateMany({
          where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
        });
        if (pendingPlanned.length) {
          await tx.plannedExpenseReminderEvent.updateMany({
            where: { userId, id: { in: pendingPlanned.map((row) => row.id) }, confirmedAt: null },
            data: { confirmedAt: now },
          });
        }
        return { confirmed: true };
      }

      const occurrences = await tx.subscriptionReminderEvent.findMany({
        where: { userId, id: { in: unique } },
        select: {
          id: true, periodOn: true, confirmedAt: true, subscriptionId: true,
          subscription: { select: { nextRenewalOn: true, enabled: true, deletedAt: true } },
        },
      });
      const resolved = new Set([...legacy.map((row) => row.id), ...occurrences.map((row) => row.id)]);
      if (resolved.size !== unique.length) throw new AuthProblem('NOT_FOUND');

      const pendingOccurrences = occurrences.filter((row) => {
        if (row.confirmedAt !== null) return false;
        // Only an occurrence that still matches the subscription's current period may advance it.
        return row.subscription.deletedAt === null && row.subscription.enabled
          && formatSubscriptionDate(row.subscription.nextRenewalOn) === formatSubscriptionDate(row.periodOn);
      });
      if (pendingOccurrences.length !== occurrences.filter((row) => row.confirmedAt === null).length) {
        throw new AuthProblem('NOT_FOUND');
      }

      await tx.reminderEvent.updateMany({
        where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
      });
      if (pendingOccurrences.length) {
        await tx.subscriptionReminderEvent.updateMany({
          where: { userId, id: { in: pendingOccurrences.map((row) => row.id) }, confirmedAt: null },
          data: { confirmedAt: now },
        });
        await advanceConfirmedOccurrences(tx, {
          userId,
          occurrences: pendingOccurrences.map((row) => ({ subscriptionId: row.subscriptionId, periodOn: row.periodOn })),
          today: businessDateAt(now),
          now,
        });
      }
      return { confirmed: true };
    });
  }

  defer(identity: Identity, group: ReminderGroup, businessDay: string, ids?: string[]) {
    return this.authorized(identity, true, async (tx) => {
      const today = businessDateAt(this.now());
      if (businessDay > today) throw invalidReminder();
      // A lost response retried after midnight must not suppress reminders for a new day.
      if (businessDay !== today) return { businessDay };
      const userId = identity.userId;
      if (ids === undefined) {
        const key = { userId, group };
        await tx.reminderDeferral.upsert({
          where: { userId_group: key }, create: { ...key, businessDay }, update: { businessDay },
        });
        return { businessDay };
      }
      const data = { deferredDay: businessDay };
      const legacy = { userId, group, id: { in: ids } };
      if (group === 'subscription' || group === 'planned_expense') {
        // 已确认或重复推迟的旧事件可能没有更新行。按归属识别旧 ID，纯旧批次不依赖期次表。
        const rows = await tx.reminderEvent.findMany({ where: legacy, select: { id: true } });
        const legacyIds = new Set(rows.map((row) => row.id));
        const occurrenceIds = ids.filter((id) => !legacyIds.has(id));
        if (occurrenceIds.length) {
          const where = { userId, id: { in: occurrenceIds }, confirmedAt: null };
          if (group === 'subscription') {
            await tx.subscriptionReminderEvent.updateMany({
              where: { ...where, subscription: { is: { deletedAt: null } } }, data,
            });
          } else {
            await tx.plannedExpenseReminderEvent.updateMany({
              where: { ...where, plannedExpense: { is: { deletedAt: null } } }, data,
            });
          }
        }
        if (!legacyIds.size) return { businessDay };
      }
      await tx.reminderEvent.updateMany({ where: { ...legacy, confirmedAt: null }, data });
      return { businessDay };
    });
  }

  // Producers supply a stable occurrence key. Even a confirmed event keeps its key,
  // so replaying the producer cannot put that same occurrence back in the queue.
  async enqueue({ userId, group, sourceKey, title, detail, budgetPercent, plannedExpenseId }: ReminderProducerInput,
    client: Prisma.TransactionClient = this.prisma) {
    const { id } = await enqueueReminder(client, {
      userId, group, sourceKey, title, detail,
      ...(budgetPercent === undefined ? {} : { budgetPercent }),
      ...(plannedExpenseId === undefined ? {} : { plannedExpenseId }),
    });
    return { id };
  }
}
