import { createHash, randomUUID } from 'node:crypto';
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
  DEFAULT_REMINDER_PREFERENCES, MAX_CUSTOM_BUDGET_PERCENT, REMINDER_GROUPS,
  enabledBudgetPercentages, invalidReminder, type ReminderPreferences,
} from './reminder-input.js';

export const REMINDER_CLOCK = Symbol('REMINDER_CLOCK');

const preferenceSelect = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true,
  plannedExpenseEnabled: true, customBudgetPercent: true, version: true,
} as const;

function isBudget(group: ReminderGroup): boolean {
  return group === 'week_budget' || group === 'month_budget';
}

function enabled(group: ReminderGroup, preferences: ReminderPreferences): boolean {
  if (isBudget(group)) return preferences.budgetEnabled;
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

  savePreferences(identity: Identity, input: ReminderPreferences) {
    return this.authorized(identity, true, async (tx) => {
      const userId = identity.userId;
      const current = await this.read(tx, userId);
      const { version: expectedVersion, ...values } = input;
      // A replay of an already applied value has no side effect. A stale, different write
      // must not undo a later change made on another device.
      if (Object.entries(values).every(([key, value]) => current[key as keyof typeof values] === value)) return current;
      if (expectedVersion !== current.version || current.version === 2147483647) {
        throw new ConflictException({
          code: ErrorCode.REMINDER_PREFERENCE_CONFLICT, message: '提醒设置已在其他地方更新，请重新读取',
        });
      }
      const data = { ...values, version: current.version + 1 };
      return tx.reminderPreference.upsert({
        where: { userId }, create: { userId, ...data }, update: data, select: preferenceSelect,
      });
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
          OR: groups.map((group) => isBudget(group)
            ? { group, OR: [{ budgetPercent: null }, { budgetPercent: { in: enabledBudgetPercentages(preferences) } }] }
            : { group }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, group: true, title: true, detail: true },
      });
      return {
        groups: groups.map((group) => ({
          group,
          items: events.filter((event) => event.group === group)
            .map(({ id, title, detail }) => ({ id, title, detail })),
        })).filter(({ items }) => items.length),
      };
    });
  }

  confirm(identity: Identity, group: ReminderGroup, ids: string[]) {
    return this.authorized(identity, true, async (tx) => {
      const where = { userId: identity.userId, group, id: { in: ids } };
      if (await tx.reminderEvent.count({ where }) !== ids.length) throw new AuthProblem('NOT_FOUND');
      await tx.reminderEvent.updateMany({
        where: { ...where, confirmedAt: null }, data: { confirmedAt: this.now() },
      });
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
    if (!sourceKey.trim() || sourceKey.length > 512 || !title.trim() || title.length > 120 ||
        !detail.trim() || detail.length > 280 ||
        (budgetPercent !== undefined && (!isBudget(group) || !Number.isInteger(budgetPercent) ||
          budgetPercent < 1 || budgetPercent > MAX_CUSTOM_BUDGET_PERCENT))) {
      throw invalidReminder();
    }
    const sourceKeyHash = createHash('sha256').update(sourceKey).digest('hex');
    try {
      return await client.reminderEvent.create({
        data: { id: randomUUID().replaceAll('-', ''), userId, group, sourceKeyHash, title, detail, budgetPercent },
        select: { id: true },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      return client.reminderEvent.findUniqueOrThrow({
        where: { userId_group_sourceKeyHash: { userId, group, sourceKeyHash } }, select: { id: true },
      });
    }
  }
}
