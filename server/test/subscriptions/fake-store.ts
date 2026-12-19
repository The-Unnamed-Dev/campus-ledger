import { Prisma } from '../../src/generated/prisma/client.js';
import { formatSubscriptionDate } from '../../src/subscriptions/subscription-reminders.js';

export type SubRow = {
  id: string;
  userId: string;
  name: string;
  amountMinor: bigint;
  cycle: 'monthly' | 'quarterly' | 'yearly';
  nextRenewalOn: Date;
  renewalDay: number | null;
  leadDays: number | null;
  note: string | null;
  enabled: boolean;
  version: number;
  canceledAt: Date | null;
  deletedAt: Date | null;
  lastConfirmedOn: Date | null;
  createRequestHash: string | null;
  createSnapshot: string | null;
  lastWriteVersion: number | null;
  lastWriteHash: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type OccurrenceRow = {
  id: string;
  userId: string;
  subscriptionId: string;
  periodOn: Date;
  title: string;
  detail: string;
  deferredDay?: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
};

type Where = Record<string, unknown>;

export type LegacyEventRow = {
  id: string;
  userId: string;
  group: 'week_budget' | 'month_budget' | 'subscription' | 'planned_expense';
  sourceKeyHash: string;
  title: string;
  detail: string;
  budgetPercent: number | null;
  deferredDay?: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
};

type EventRow = Pick<LegacyEventRow, 'id' | 'userId' | 'deferredDay' | 'confirmedAt'>
  & Partial<Pick<LegacyEventRow, 'group' | 'budgetPercent'>>;

// #101 旧事件、订阅和计划期次共用相同的待确认与日期条件。
export function matchesEvent(row: EventRow, where: Where): boolean {
  if (where['userId'] !== undefined && row.userId !== where['userId']) return false;
  if (where['confirmedAt'] === null && row.confirmedAt !== null) return false;
  const ids = where['id'] as { in?: string[] } | undefined;
  if (ids?.in && !ids.in.includes(row.id)) return false;
  if (typeof where['group'] === 'string' && row.group !== where['group']) return false;
  const percent = where['budgetPercent'] as { in: number[] } | null | undefined;
  if (percent === null && row.budgetPercent !== null) return false;
  if (percent && (row.budgetPercent == null || !percent.in.includes(row.budgetPercent))) return false;
  const day = where['deferredDay'] as { lt: string } | null | undefined;
  if (day === null && row.deferredDay != null) return false;
  if (day && (row.deferredDay == null || row.deferredDay >= day.lt)) return false;
  const and = where['AND'] as Where[] | undefined;
  const or = where['OR'] as Where[] | undefined;
  return (!and || and.every((clause) => matchesEvent(row, clause)))
    && (!or || or.some((clause) => matchesEvent(row, clause)));
}

function samePeriod(row: OccurrenceRow, key: { userId: string; subscriptionId: string; periodOn: Date }): boolean {
  return row.userId === key.userId && row.subscriptionId === key.subscriptionId
    && formatSubscriptionDate(row.periodOn) === formatSubscriptionDate(key.periodOn);
}

/**
 * In-memory stand-in for the Prisma models #103 touches. It keeps both stores separate, the way
 * production does, so a test cannot accidentally pass by writing to the wrong table.
 */
export function createStore({
  subscriptions = [],
  occurrences = [],
  reminderEvents = [],
  preferences = { subscriptionEnabled: true, subscriptionLeadDays: 3 },
}: {
  subscriptions?: SubRow[];
  occurrences?: OccurrenceRow[];
  reminderEvents?: LegacyEventRow[];
  preferences?: { subscriptionEnabled: boolean; subscriptionLeadDays: number };
} = {}) {
  const subs = subscriptions.map((row) => ({ ...row }));
  const occ: OccurrenceRow[] = occurrences.map((row) => ({ deferredDay: null, ...row }));
  const legacy: LegacyEventRow[] = reminderEvents.map((row) => ({ deferredDay: null, ...row }));
  const deferrals: Array<{ userId: string; group: string; businessDay: string }> = [];
  let failNextOccurrenceRead = false;

  const matchesSub = (row: SubRow, where: Where): boolean => {
    if (where['id'] !== undefined && row.id !== where['id']) return false;
    if (where['userId'] !== undefined && row.userId !== where['userId']) return false;
    if (where['version'] !== undefined && row.version !== where['version']) return false;
    if (where['enabled'] !== undefined && row.enabled !== where['enabled']) return false;
    if (where['deletedAt'] === null && row.deletedAt !== null) return false;
    const renewal = where['nextRenewalOn'] as { lte?: Date } | undefined;
    if (renewal?.lte && row.nextRenewalOn.getTime() > renewal.lte.getTime()) return false;
    return true;
  };

  const applySubUpdate = (row: SubRow, data: Record<string, unknown>) => {
    const { version, ...rest } = data as { version?: { increment: number }; [key: string]: unknown };
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) (row as Record<string, unknown>)[key] = value;
    }
    if (version) row.version += version.increment;
    row.updatedAt = new Date('2026-12-01T00:00:00.000Z');
  };

  const matchesOccurrence = (row: OccurrenceRow, where: Where): boolean => {
    if (!matchesEvent(row, where)) return false;
    if (where['subscriptionId'] !== undefined && row.subscriptionId !== where['subscriptionId']) return false;
    const subscription = where['subscription'] as { is?: Record<string, unknown> } | undefined;
    if (subscription?.is) {
      const parent = subs.find((candidate) => candidate.id === row.subscriptionId);
      if (!parent) return false;
      for (const [key, value] of Object.entries(subscription.is)) {
        if ((parent as Record<string, unknown>)[key] !== value) return false;
      }
    }
    return true;
  };

  const withSubscription = (row: OccurrenceRow) => ({
    ...row,
    subscription: subs.find((candidate) => candidate.id === row.subscriptionId),
  });

  const tx = {
    reminderPreference: { findUnique: async () => preferences },
    reminderDeferral: {
      findMany: async ({ where }: { where: Where }) => {
        const gte = (where['businessDay'] as { gte?: string } | undefined)?.gte;
        return deferrals.filter((row) => row.userId === where['userId'] && (!gte || row.businessDay >= gte));
      },
      upsert: async ({ where, create, update }: {
        where: { userId_group: { userId: string; group: string } };
        create: { userId: string; group: string; businessDay: string };
        update: { businessDay: string };
      }) => {
        const existing = deferrals.find(
          (row) => row.userId === where.userId_group.userId && row.group === where.userId_group.group,
        );
        if (existing) {
          existing.businessDay = update.businessDay;
          return existing;
        }
        const created = { ...create };
        deferrals.push(created);
        return created;
      },
    },
    reminderEvent: {
      findMany: async ({ where }: { where: Where }) => legacy.filter((row) => matchesEvent(row, where)),
      updateMany: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const targets = legacy.filter((row) => matchesEvent(row, where));
        for (const row of targets) Object.assign(row, data);
        return { count: targets.length };
      },
    },
    subscription: {
      findUnique: async ({ where }: { where: { id: string } }) => subs.find((row) => row.id === where.id) ?? null,
      findFirst: async ({ where }: { where: Where }) => subs.find((row) => matchesSub(row, where)) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
        const found = subs.find((row) => row.id === where.id);
        if (!found) throw new Error('missing subscription');
        return found;
      },
      findMany: async ({ where }: { where: Where }) => subs.filter((row) => matchesSub(row, where)),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          ...data, canceledAt: null, deletedAt: null, lastConfirmedOn: null, createSnapshot: null,
          lastWriteVersion: null, lastWriteHash: null,
          createdAt: new Date('2026-11-01T00:00:00.000Z'), updatedAt: new Date('2026-11-01T00:00:00.000Z'),
        } as unknown as SubRow;
        subs.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = subs.find((item) => item.id === where.id);
        if (!row) throw new Error('missing subscription');
        applySubUpdate(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const row = subs.find((item) => matchesSub(item, where));
        if (!row) return { count: 0 };
        applySubUpdate(row, data);
        return { count: 1 };
      },
    },
    subscriptionReminderEvent: {
      findUnique: async ({ where }: { where: { userId_subscriptionId_periodOn: {
        userId: string; subscriptionId: string; periodOn: Date } } }) =>
        occ.find((row) => samePeriod(row, where.userId_subscriptionId_periodOn)) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { userId_subscriptionId_periodOn: {
        userId: string; subscriptionId: string; periodOn: Date } } }) => {
        const found = occ.find((row) => samePeriod(row, where.userId_subscriptionId_periodOn));
        if (!found) throw new Error('missing occurrence');
        return found;
      },
      create: async ({ data }: { data: Omit<OccurrenceRow, 'confirmedAt' | 'createdAt'> & { createdAt?: Date } }) => {
        if (occ.some((row) => samePeriod(row, data as unknown as OccurrenceRow))) {
          throw new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' });
        }
        const row: OccurrenceRow = {
          deferredDay: null, ...data, confirmedAt: null, createdAt: data.createdAt ?? new Date('2026-11-01T00:00:00.000Z'),
        };
        occ.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = occ.find((item) => item.id === where.id);
        if (!row) throw new Error('missing occurrence');
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const targets = occ.filter((row) => matchesOccurrence(row, where));
        for (const row of targets) Object.assign(row, data);
        return { count: targets.length };
      },
      findMany: async ({ where }: { where: Where }) => {
        if (failNextOccurrenceRead) {
          failNextOccurrenceRead = false;
          throw new Error('occurrence store unavailable');
        }
        return occ.filter((row) => matchesOccurrence(row, where)).map(withSubscription);
      },
      deleteMany: async ({ where }: { where: Where }) => {
        const targets = occ.filter((row) => matchesOccurrence(row, where));
        for (const row of targets) occ.splice(occ.indexOf(row), 1);
        return { count: targets.length };
      },
    },
  } as unknown as Prisma.TransactionClient;

  return {
    tx,
    subs,
    occ,
    legacy,
    deferrals,
    /** Makes the next occurrence read fail, to prove other groups still render. */
    failOccurrenceRead: () => { failNextOccurrenceRead = true; },
  };
}
