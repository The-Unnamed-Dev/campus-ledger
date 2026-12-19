import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';
import type { SubscriptionCycle } from '../generated/prisma/enums.js';
import { daysInMonth } from '../ledger/business-date.js';
import { formatMinorAmount } from '../ledger/money.js';
import { DEFAULT_REMINDER_PREFERENCES } from '../reminders/reminder-input.js';
import { MAX_SUBSCRIPTION_LEAD_DAYS } from './subscription-input.js';

export const SUBSCRIPTION_REMINDER_GROUP = 'subscription' as const;

export interface ReminderSubscription {
  id: string;
  name: string;
  amountMinor: bigint;
  cycle: SubscriptionCycle;
  nextRenewalOn: Date;
  renewalDay: number | null;
  leadDays: number | null;
  enabled: boolean;
}

export interface SubscriptionReminderPreferences {
  subscriptionEnabled: boolean;
  subscriptionLeadDays: number;
}

/** Renewal dates are stored as `DATE`; more than 9999 years would leave the calendar. */
export class RenewalDateOutOfRange extends Error {}

const DAY_MS = 24 * 60 * 60 * 1000;

export function formatSubscriptionDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function subscriptionDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function shiftBusinessDay(value: string, days: number): string {
  return new Date(Date.parse(`${value}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Occurrence ids are 32 lowercase hex characters with a fixed `7` at index 12, so a
 * renewal event can never be mistaken for a #101 reminder id (UUID v4 keeps `4` there).
 */
export function newSubscriptionEventId(): string {
  const hex = randomUUID().replaceAll('-', '');
  return `${hex.slice(0, 12)}7${hex.slice(13)}`;
}

/**
 * Adds whole calendar months or years and clamps to the target month's last day using the
 * subscription's saved day-of-month: 01-31 monthly goes 02-28 and then 03-31, not 03-28.
 */
export function advanceRenewalOn(
  periodOn: string, cycle: SubscriptionCycle, renewalDay: number | null,
): string {
  const [year, month, day] = periodOn.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) throw new Error('invalid renewal date');
  const months = cycle === 'monthly' ? 1 : cycle === 'quarterly' ? 3 : 12;
  const absolute = month - 1 + months;
  const nextYear = year + Math.floor(absolute / 12);
  const nextMonth = (absolute % 12) + 1;
  if (nextYear > 9999) throw new RenewalDateOutOfRange('renewal date out of range');
  const nextDay = Math.min(renewalDay ?? day, daysInMonth(nextYear, nextMonth));
  return `${nextYear.toString().padStart(4, '0')}-${nextMonth.toString().padStart(2, '0')}-`
    + nextDay.toString().padStart(2, '0');
}

export function renewalReminderDue(periodOn: Date, leadDays: number, today: string): boolean {
  return formatSubscriptionDate(periodOn) <= shiftBusinessDay(today, leadDays);
}

export function subscriptionReminderText(
  subscription: Pick<ReminderSubscription, 'name' | 'amountMinor'>, periodOn: string, today: string,
) {
  const amount = formatMinorAmount(subscription.amountMinor);
  const daysLate = Math.round((Date.parse(`${today}T00:00:00.000Z`)
    - Date.parse(`${periodOn}T00:00:00.000Z`)) / DAY_MS);
  if (daysLate > 0) {
    return {
      title: `${subscription.name} 续费已逾期 ${daysLate} 天`,
      detail: `每期 ${amount} 元，原续费日 ${periodOn}。确认后按周期顺延到下一期。`,
    };
  }
  return {
    title: `${subscription.name} 将于 ${periodOn} 续费`,
    detail: `每期 ${amount} 元。确认后按周期顺延到下一期。`,
  };
}

export async function readSubscriptionPreferences(
  tx: Prisma.TransactionClient, userId: string,
): Promise<SubscriptionReminderPreferences> {
  return await tx.reminderPreference.findUnique({
    where: { userId }, select: { subscriptionEnabled: true, subscriptionLeadDays: true },
  }) ?? {
    subscriptionEnabled: DEFAULT_REMINDER_PREFERENCES.subscriptionEnabled,
    subscriptionLeadDays: DEFAULT_REMINDER_PREFERENCES.subscriptionLeadDays,
  };
}

/**
 * Withdrawing deletes the pending row: the old event id stops resolving, the period is free
 * for a fresh id, and confirmed occurrences stay untouched as history.
 */
export async function revokePendingOccurrence(
  tx: Prisma.TransactionClient, userId: string, subscriptionId: string,
): Promise<number> {
  const { count } = await tx.subscriptionReminderEvent.deleteMany({
    where: { userId, subscriptionId, confirmedAt: null },
  });
  return count;
}

/** Idempotent: the same period never produces a second row, and a confirmed period is final. */
export async function enqueueOccurrence(
  tx: Prisma.TransactionClient,
  { userId, subscription, periodOn, today }: {
    userId: string;
    subscription: ReminderSubscription;
    periodOn: Date;
    today: string;
  },
): Promise<{ id: string; created: boolean }> {
  const period = formatSubscriptionDate(periodOn);
  const text = subscriptionReminderText(subscription, period, today);
  const existing = await tx.subscriptionReminderEvent.findUnique({
    where: {
      userId_subscriptionId_periodOn: { userId, subscriptionId: subscription.id, periodOn: subscriptionDate(period) },
    },
    select: { id: true, confirmedAt: true },
  });
  if (existing) {
    if (!existing.confirmedAt) {
      // Overdue wording follows the current business day while the id stays stable.
      await tx.subscriptionReminderEvent.update({ where: { id: existing.id }, data: text });
    }
    return { id: existing.id, created: false };
  }
  try {
    const row = await tx.subscriptionReminderEvent.create({
      data: {
        id: newSubscriptionEventId(),
        userId,
        subscriptionId: subscription.id,
        periodOn: subscriptionDate(period),
        ...text,
      },
      select: { id: true },
    });
    return { id: row.id, created: true };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const raced = await tx.subscriptionReminderEvent.findUniqueOrThrow({
      where: {
        userId_subscriptionId_periodOn: { userId, subscriptionId: subscription.id, periodOn: subscriptionDate(period) },
      },
      select: { id: true },
    });
    return { id: raced.id, created: false };
  }
}

/**
 * Withdraws the pending occurrence of this subscription and, when the account switch is on and
 * the current period is inside the lead window, queues it again under a new id.
 */
export async function syncSubscriptionOccurrence(
  tx: Prisma.TransactionClient,
  { userId, subscription, preferences, today }: {
    userId: string;
    subscription: ReminderSubscription;
    preferences?: SubscriptionReminderPreferences;
    today: string;
  },
): Promise<{ created: boolean }> {
  await revokePendingOccurrence(tx, userId, subscription.id);
  if (!subscription.enabled) return { created: false };
  const settings = preferences ?? await readSubscriptionPreferences(tx, userId);
  if (!settings.subscriptionEnabled) return { created: false };
  const leadDays = subscription.leadDays ?? settings.subscriptionLeadDays;
  if (!renewalReminderDue(subscription.nextRenewalOn, leadDays, today)) return { created: false };
  const { created } = await enqueueOccurrence(tx, {
    userId, subscription, periodOn: subscription.nextRenewalOn, today,
  });
  return { created };
}

/**
 * Advances only the occurrences confirmed by this call. Replayed confirmations never reach
 * here, so a lost response cannot move the renewal date twice.
 */
export async function advanceConfirmedOccurrences(
  tx: Prisma.TransactionClient,
  { userId, occurrences, today, now }: {
    userId: string;
    occurrences: readonly { subscriptionId: string; periodOn: Date }[];
    today: string;
    now: Date;
  },
): Promise<number> {
  let advanced = 0;
  for (const { subscriptionId, periodOn } of occurrences) {
    const current = await tx.subscription.findFirst({
      where: { id: subscriptionId, userId, deletedAt: null },
      select: {
        id: true, name: true, amountMinor: true, cycle: true, nextRenewalOn: true,
        renewalDay: true, leadDays: true, enabled: true, version: true,
      },
    });
    if (!current || !current.enabled) continue;
    const period = formatSubscriptionDate(periodOn);
    // Only the subscription's current period may advance; a stale snapshot is a no-op.
    if (formatSubscriptionDate(current.nextRenewalOn) !== period) continue;
    let nextRenewalOn: Date;
    try {
      nextRenewalOn = subscriptionDate(advanceRenewalOn(period, current.cycle, current.renewalDay));
    } catch (error) {
      if (!(error instanceof RenewalDateOutOfRange)) throw error;
      // No representable next period: stop after confirming the last valid one.
      await tx.subscription.updateMany({
        where: { id: subscriptionId, userId, version: current.version, deletedAt: null },
        data: { enabled: false, canceledAt: now, lastConfirmedOn: subscriptionDate(period), version: { increment: 1 } },
      });
      continue;
    }
    const updated = await tx.subscription.updateMany({
      where: { id: subscriptionId, userId, version: current.version, deletedAt: null },
      data: {
        nextRenewalOn,
        lastConfirmedOn: subscriptionDate(period),
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) continue;
    advanced += 1;
    const next: ReminderSubscription = {
      id: current.id, name: current.name, amountMinor: current.amountMinor, cycle: current.cycle,
      nextRenewalOn, renewalDay: current.renewalDay, leadDays: current.leadDays, enabled: true,
    };
    await syncSubscriptionOccurrence(tx, { userId, subscription: next, today });
  }
  return advanced;
}

/** Foreground evaluation: idempotent, never rewrites the subscription itself. */
export async function evaluateSubscriptionReminders(
  tx: Prisma.TransactionClient, { userId, today }: { userId: string; today: string },
): Promise<number> {
  const preferences = await readSubscriptionPreferences(tx, userId);
  if (!preferences.subscriptionEnabled) return 0;
  const horizon = subscriptionDate(shiftBusinessDay(today, MAX_SUBSCRIPTION_LEAD_DAYS));
  const subscriptions = await tx.subscription.findMany({
    where: { userId, enabled: true, deletedAt: null, nextRenewalOn: { lte: horizon } },
    select: {
      id: true, name: true, amountMinor: true, cycle: true, nextRenewalOn: true,
      renewalDay: true, leadDays: true, enabled: true,
    },
    orderBy: [{ nextRenewalOn: 'asc' }, { id: 'asc' }],
  });
  let created = 0;
  for (const subscription of subscriptions) {
    const leadDays = subscription.leadDays ?? preferences.subscriptionLeadDays;
    if (!renewalReminderDue(subscription.nextRenewalOn, leadDays, today)) continue;
    const { created: isNew } = await enqueueOccurrence(tx, {
      userId, subscription, periodOn: subscription.nextRenewalOn, today,
    });
    if (isNew) created += 1;
  }
  return created;
}

/**
 * Shortening the account default withdraws only the occurrences that inherited it; a
 * subscription with its own lead time keeps its pending reminder.
 */
export async function revokeInheritedOutsideWindow(
  tx: Prisma.TransactionClient, { userId, today, leadDays }: { userId: string; today: string; leadDays: number },
): Promise<number> {
  const horizon = subscriptionDate(shiftBusinessDay(today, leadDays));
  const pending = await tx.subscriptionReminderEvent.findMany({
    where: { userId, confirmedAt: null, subscription: { is: { leadDays: null } } },
    select: { id: true, periodOn: true },
  });
  const stale = pending.filter((row) => formatSubscriptionDate(row.periodOn) > formatSubscriptionDate(horizon));
  if (!stale.length) return 0;
  const { count } = await tx.subscriptionReminderEvent.deleteMany({
    where: { userId, confirmedAt: null, id: { in: stale.map((row) => row.id) } },
  });
  return count;
}

/**
 * Resumes a disabled subscription at the first period on/after today that is still unconfirmed.
 *
 * The loop is bounded by `advanceRenewalOn` itself, which throws once a period would leave the
 * year 9999. There is no arbitrary step cap: a subscription that was parked a long time ago
 * still has a valid next period as long as it is representable, so capping the steps would
 * misreport a legitimate historical date as a conflict. The `advanceRenewalOn` invariant that
 * every period is strictly later than the previous one is asserted here, so a regression that
 * made dates stop advancing would fail fast instead of looping.
 */
export function resumeRenewalOn(
  from: string, cycle: SubscriptionCycle, renewalDay: number | null, today: string, lastConfirmedOn: string | null,
): string {
  let candidate = from;
  for (;;) {
    if (candidate >= today && (lastConfirmedOn === null || candidate > lastConfirmedOn)) return candidate;
    const next = advanceRenewalOn(candidate, cycle, renewalDay);
    if (next <= candidate) {
      throw new RenewalDateOutOfRange('renewal date stopped advancing');
    }
    candidate = next;
  }
}
