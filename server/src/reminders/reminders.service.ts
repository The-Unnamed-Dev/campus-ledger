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
  plannedExpenseEnabled: true, customBudgetPercent: true, subscriptionLeadDays: true, version: true,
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
      const { version: expectedVersion, subscriptionLeadDays, ...rest } = input;
      // Omitting the lead time means "keep the stored value", so clients released
      // before #103 cannot reset it by saving the other toggles.
      const values = subscriptionLeadDays === undefined ? rest : { ...rest, subscriptionLeadDays };
      // A replay of an already applied value has no side effect. A stale, different write
      // must not undo a later change made on another device.
      if (Object.entries(values).every(([key, value]) => current[key as keyof typeof values] === value)) return current;
      if (expectedVersion !== current.version || current.version === 2147483647) {
        throw new ConflictException({
          code: ErrorCode.REMINDER_PREFERENCE_CONFLICT, message: '提醒设置已在其他地方更新，请重新读取',
        });
      }
      const data = { ...values, version: current.version + 1 };
      const saved = await tx.reminderPreference.upsert({
        where: { userId }, create: { userId, ...data }, update: data, select: preferenceSelect,
      });
      // Shortening the default withdraws the occurrences that inherited it, in this transaction.
      if (subscriptionLeadDays !== undefined && subscriptionLeadDays !== current.subscriptionLeadDays) {
        await revokeInheritedOutsideWindow(tx, {
          userId, today: businessDateAt(this.now()), leadDays: subscriptionLeadDays,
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

      const events = await tx.reminderEvent.findMany({
        where: {
          userId, confirmedAt: null,
          OR: groups.map((group) => isBudgetGroup(group)
            ? { group, OR: [{ budgetPercent: null }, { budgetPercent: { in: enabledBudgetPercentages(preferences) } }] }
            : { group }),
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
            where: { userId, confirmedAt: null, subscription: { is: { enabled: true } } },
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

      return {
        groups: groups.map((group) => ({
          group,
          items: [
            ...events.filter((event) => event.group === group),
            ...(group === 'subscription' ? occurrences : []),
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
      if (group !== 'subscription') {
        const events = await tx.reminderEvent.findMany({
          where: { userId, group, id: { in: unique } }, select: { id: true },
        });
        if (events.length !== unique.length) throw new AuthProblem('NOT_FOUND');
        await tx.reminderEvent.updateMany({
          where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
        });
        return { confirmed: true };
      }

      // A batch may carry #101 ids and renewal occurrence ids; validate all of them first so
      // one stale id rejects the whole batch without confirming anything.
      const legacy = await tx.reminderEvent.findMany({
        where: { userId, group, id: { in: unique } }, select: { id: true, confirmedAt: true },
      });
      // Purely legacy batch: confirm it without touching the new table, so an unreadable
      // renewal store cannot block the entries that #101 already serves.
      if (legacy.length === unique.length) {
        await tx.reminderEvent.updateMany({
          where: { userId, group, id: { in: unique }, confirmedAt: null }, data: { confirmedAt: now },
        });
        return { confirmed: true };
      }
      const occurrences = await tx.subscriptionReminderEvent.findMany({
        where: { userId, id: { in: unique } },
        select: {
          id: true, periodOn: true, confirmedAt: true, subscriptionId: true,
          subscription: { select: { nextRenewalOn: true, enabled: true } },
        },
      });
      const resolved = new Set([...legacy.map((row) => row.id), ...occurrences.map((row) => row.id)]);
      if (resolved.size !== unique.length) throw new AuthProblem('NOT_FOUND');

      const pendingOccurrences = occurrences.filter((row) => {
        if (row.confirmedAt !== null) return false;
        // Only an occurrence that still matches the subscription's current period may advance it.
        return row.subscription.enabled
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

  defer(identity: Identity, group: ReminderGroup, businessDay: string) {
    return this.authorized(identity, true, async (tx) => {
      const today = businessDateAt(this.now());
      if (businessDay > today) throw invalidReminder();
      // A lost response retried after midnight must not suppress the group for a new day.
      if (businessDay === today) {
        const key = { userId: identity.userId, group };
        await tx.reminderDeferral.upsert({
          where: { userId_group: key }, create: { ...key, businessDay }, update: { businessDay },
        });
      }
      return { businessDay };
    });
  }

  // Producers supply a stable occurrence key. Even a confirmed event keeps its key,
  // so replaying the producer cannot put that same occurrence back in the queue.
  async enqueue({ userId, group, sourceKey, title, detail, budgetPercent }: ReminderProducerInput,
    client: Prisma.TransactionClient = this.prisma) {
    const { id } = await enqueueReminder(client, {
      userId, group, sourceKey, title, detail, ...(budgetPercent === undefined ? {} : { budgetPercent }),
    });
    return { id };
  }
}
