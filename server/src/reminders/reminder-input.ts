import { BadRequestException } from '@nestjs/common';
import { parseBusinessDate } from '../ledger/business-date.js';
import type { ReminderGroup } from '../generated/prisma/enums.js';

export const REMINDER_GROUPS = ['week_budget', 'month_budget', 'subscription', 'planned_expense'] as const;
export const BUDGET_PRESETS = [80, 100] as const;
export const MAX_CUSTOM_BUDGET_PERCENT = 10000;
const MAX_CONFIRMATION_ITEMS = 500;
const MAX_VERSION = 2147483647;

export interface ReminderPreferences {
  dailyLedgerEnabled: boolean;
  budgetEnabled: boolean;
  subscriptionEnabled: boolean;
  plannedExpenseEnabled: boolean;
  customBudgetPercent: number | null;
  version: number;
}

export const DEFAULT_REMINDER_PREFERENCES: Readonly<ReminderPreferences> = {
  dailyLedgerEnabled: false,
  budgetEnabled: true,
  subscriptionEnabled: true,
  plannedExpenseEnabled: true,
  customBudgetPercent: null,
  version: 0,
};

export const invalidReminder = () => new BadRequestException({
  code: 'VALIDATION_ERROR',
  message: '提醒请求参数无效',
});

function readObject(body: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key))) {
    throw invalidReminder();
  }
  return body as Record<string, unknown>;
}

export function readPreferences(body: unknown): ReminderPreferences {
  const { dailyLedgerEnabled, budgetEnabled, subscriptionEnabled, plannedExpenseEnabled, customBudgetPercent, version } =
    readObject(body, Object.keys(DEFAULT_REMINDER_PREFERENCES));
  if (typeof dailyLedgerEnabled !== 'boolean' || typeof budgetEnabled !== 'boolean' ||
      typeof subscriptionEnabled !== 'boolean' || typeof plannedExpenseEnabled !== 'boolean' ||
      typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > MAX_VERSION ||
      (customBudgetPercent !== null && (typeof customBudgetPercent !== 'number' ||
        !Number.isInteger(customBudgetPercent) || customBudgetPercent < 1 ||
        customBudgetPercent > MAX_CUSTOM_BUDGET_PERCENT))) {
    throw invalidReminder();
  }
  const custom = customBudgetPercent === 80 || customBudgetPercent === 100 ? null : customBudgetPercent;
  return { dailyLedgerEnabled, budgetEnabled, subscriptionEnabled, plannedExpenseEnabled, customBudgetPercent: custom, version };
}

export function readReminderGroup(value: string): ReminderGroup {
  const group = REMINDER_GROUPS.find((candidate) => candidate === value);
  if (!group) throw invalidReminder();
  return group;
}

export function readConfirmation(body: unknown): string[] {
  const { ids } = readObject(body, ['ids']);
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CONFIRMATION_ITEMS ||
      ids.some((id: unknown) => typeof id !== 'string' || id.length !== 32 || !/^[a-f0-9]{32}$/.test(id)) ||
      new Set(ids).size !== ids.length) throw invalidReminder();
  return ids as string[];
}

export function readDeferralDay(body: unknown): string {
  const { businessDay } = readObject(body, ['businessDay']);
  if (typeof businessDay !== 'string' || businessDay.length !== 10) throw invalidReminder();
  try {
    return parseBusinessDate(businessDay);
  } catch {
    throw invalidReminder();
  }
}

export function enabledBudgetPercentages(preferences: ReminderPreferences): number[] {
  return preferences.customBudgetPercent === null ? [...BUDGET_PRESETS] : [...BUDGET_PRESETS, preferences.customBudgetPercent];
}
