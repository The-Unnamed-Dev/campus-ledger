import { BadRequestException } from '@nestjs/common';
import { parseBusinessDate } from '../ledger/business-date.js';
import type { ReminderGroup } from '../generated/prisma/enums.js';

export const REMINDER_GROUPS = ['week_budget', 'month_budget', 'subscription', 'planned_expense'] as const;
export const BUDGET_PRESETS = [80, 100] as const;
export const MAX_CUSTOM_BUDGET_PERCENT = 10000;
export const MAX_PLANNED_LEAD_DAYS = 30;
export const MAX_SUBSCRIPTION_LEAD_DAYS = 30;
const MAX_EVENT_IDS = 500;
const MAX_VERSION = 2147483647;

export interface ReminderPreferences {
  dailyLedgerEnabled: boolean;
  budgetEnabled: boolean;
  subscriptionEnabled: boolean;
  plannedExpenseEnabled: boolean;
  /** #104: 计划支出提前量，0～30，数据库默认 3，非空。 */
  plannedExpenseLeadDays: number;
  customBudgetPercent: number | null;
  subscriptionLeadDays: number;
  version: number;
}

/**
 * #103 与 #104 各新增一个提前量，两者都按「省略即保留现值」处理：不认识新字段的
 * 旧客户端继续写入其余开关时，不会把已存的提前量重置。
 */
export interface ReminderPreferenceInput
  extends Omit<ReminderPreferences, 'subscriptionLeadDays' | 'plannedExpenseLeadDays'> {
  subscriptionLeadDays?: number;
  plannedExpenseLeadDays?: number;
}

export const DEFAULT_REMINDER_PREFERENCES: Readonly<ReminderPreferences> = {
  dailyLedgerEnabled: false,
  budgetEnabled: true,
  subscriptionEnabled: true,
  plannedExpenseEnabled: true,
  plannedExpenseLeadDays: 3,
  customBudgetPercent: null,
  subscriptionLeadDays: 3,
  version: 0,
};

export const invalidReminder = () => new BadRequestException({
  code: 'VALIDATION_ERROR',
  message: '提醒请求参数无效',
});

function readObject(body: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      keys.some((key) => !Object.hasOwn(body, key)) ||
      Object.keys(body).some((key) => !keys.includes(key) && !optional.includes(key))) {
    throw invalidReminder();
  }
  return body as Record<string, unknown>;
}

const PREFERENCE_REQUIRED_KEYS = [
  'dailyLedgerEnabled', 'budgetEnabled', 'subscriptionEnabled', 'plannedExpenseEnabled', 'customBudgetPercent', 'version',
] as const;

/** 两个提前量都可省略（省略即保留现值）；两列都非空，显式 null 一律拒绝。 */
const PREFERENCE_OPTIONAL_KEYS = ['subscriptionLeadDays', 'plannedExpenseLeadDays'] as const;

function readPreferenceObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidReminder();
  const allowed = new Set<string>([...PREFERENCE_REQUIRED_KEYS, ...PREFERENCE_OPTIONAL_KEYS]);
  if (Object.keys(body).some((key) => !allowed.has(key)) ||
      PREFERENCE_REQUIRED_KEYS.some((key) => !Object.hasOwn(body, key))) throw invalidReminder();
  return body as Record<string, unknown>;
}

export function readPreferences(body: unknown): ReminderPreferenceInput {
  const values = readPreferenceObject(body);
  const { dailyLedgerEnabled, budgetEnabled, subscriptionEnabled, plannedExpenseEnabled, customBudgetPercent, version,
    subscriptionLeadDays, plannedExpenseLeadDays } = values;
  if (typeof dailyLedgerEnabled !== 'boolean' || typeof budgetEnabled !== 'boolean' ||
      typeof subscriptionEnabled !== 'boolean' || typeof plannedExpenseEnabled !== 'boolean' ||
      typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > MAX_VERSION ||
      (customBudgetPercent !== null && (typeof customBudgetPercent !== 'number' ||
        !Number.isInteger(customBudgetPercent) || customBudgetPercent < 1 ||
        customBudgetPercent > MAX_CUSTOM_BUDGET_PERCENT)) ||
      (subscriptionLeadDays !== undefined && !isLeadDays(subscriptionLeadDays, MAX_SUBSCRIPTION_LEAD_DAYS)) ||
      (plannedExpenseLeadDays !== undefined && !isLeadDays(plannedExpenseLeadDays, MAX_PLANNED_LEAD_DAYS))) {
    throw invalidReminder();
  }
  const custom = customBudgetPercent === 80 || customBudgetPercent === 100 ? null : customBudgetPercent;
  return {
    dailyLedgerEnabled, budgetEnabled, subscriptionEnabled, plannedExpenseEnabled, customBudgetPercent: custom,
    ...(subscriptionLeadDays === undefined ? {} : { subscriptionLeadDays }),
    ...(plannedExpenseLeadDays === undefined ? {} : { plannedExpenseLeadDays }),
    version,
  };
}

// 类型谓词：readPreferences 用它把 unknown 收窄成 number，两个提前量才不必各自断言。
function isLeadDays(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

export function readReminderGroup(value: string): ReminderGroup {
  const group = REMINDER_GROUPS.find((candidate) => candidate === value);
  if (!group) throw invalidReminder();
  return group;
}

function readEventIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_EVENT_IDS ||
      ids.some((id: unknown) => typeof id !== 'string' || id.length !== 32 || !/^[a-f0-9]{32}$/.test(id)) ||
      new Set(ids).size !== ids.length) throw invalidReminder();
  return ids as string[];
}

export function readConfirmation(body: unknown): string[] {
  const { ids } = readObject(body, ['ids']);
  return readEventIds(ids);
}

export interface ReminderDeferralInput {
  businessDay: string;
  ids?: string[];
}

export function readDeferral(body: unknown): ReminderDeferralInput {
  const values = readObject(body, ['businessDay'], ['ids']);
  const { businessDay } = values;
  if (typeof businessDay !== 'string' || businessDay.length !== 10) throw invalidReminder();
  let parsedDay: string;
  try {
    parsedDay = parseBusinessDate(businessDay);
  } catch {
    throw invalidReminder();
  }
  if (!Object.hasOwn(values, 'ids')) return { businessDay: parsedDay };
  return { businessDay: parsedDay, ids: readEventIds(values['ids']) };
}

export function enabledBudgetPercentages(
  preferences: Pick<ReminderPreferences, 'customBudgetPercent'>,
): number[] {
  return preferences.customBudgetPercent === null ? [...BUDGET_PRESETS] : [...BUDGET_PRESETS, preferences.customBudgetPercent];
}
