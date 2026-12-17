import { BadRequestException } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes.js';
import { businessDateAt, businessMonthBounds, parseBusinessDate } from '../ledger/business-date.js';
import { LedgerValueError } from '../ledger/ledger-value.error.js';
import { parseEntryAmount } from '../ledger/money.js';

export const MAX_BUDGET_VERSION = 2147483647;
const DAY_MS = 86400000;
export const BUDGET_WRITE_FIELDS = new Set(['period', 'start', 'amount', 'expectedVersion']);

export interface BudgetCycle {
  period: 'week' | 'month';
  start: string;
  end: string;
}
export interface BudgetSetting {
  cycle: BudgetCycle;
  amountMinor: bigint;
  expectedVersion: number;
}
export interface BudgetDeletion {
  cycle: BudgetCycle;
  expectedVersion: number;
}

export const invalidBudget = () => new BadRequestException({
  code: ErrorCode.VALIDATION_ERROR, message: '预算请求参数无效',
});

function cycleOf(period: unknown, value: unknown): BudgetCycle {
  if (period !== 'week' && period !== 'month') throw invalidBudget();
  try {
    const start = parseBusinessDate(value);
    if (start !== start.trim()) throw invalidBudget();
    if (period === 'month') {
      const bounds = businessMonthBounds(start.slice(0, 7));
      if (bounds.start !== start || bounds.endExclusive === undefined) throw invalidBudget();
      return { period, start, end: bounds.endExclusive };
    }
    // UTC is used only for arithmetic on a timezone-free civil date. The input
    // already names the start of the period in the Asia/Shanghai calendar.
    const monday = new Date(`${start}T00:00:00.000Z`);
    if (monday.getUTCDay() !== 1) throw invalidBudget();
    const next = new Date(monday.getTime() + 7 * DAY_MS).toISOString().split('T')[0];
    return { period, start, end: parseBusinessDate(next) };
  } catch (error) {
    if (error instanceof LedgerValueError) throw invalidBudget();
    throw error;
  }
}

export function currentBudgetCycles(instant: Date): BudgetCycle[] {
  const today = businessDateAt(instant);
  const civilDate = new Date(`${today}T00:00:00.000Z`);
  const daysSinceMonday = (civilDate.getUTCDay() + 6) % 7;
  const monday = new Date(civilDate.getTime() - daysSinceMonday * DAY_MS).toISOString().slice(0, 10);
  return [cycleOf('week', monday), cycleOf('month', `${today.slice(0, 7)}-01`)];
}

export function parseBudgetQuery(query: URLSearchParams): BudgetCycle {
  const fields = new Map<string, string>();
  for (const [key, value] of query) {
    if ((key !== 'period' && key !== 'start') || fields.has(key)) throw invalidBudget();
    fields.set(key, value);
  }
  return cycleOf(fields.get('period'), fields.get('start'));
}

/** #175：清除预算的版本头（十进制正整数，不接受前导零），与 X-Ledger-Version / x-subscription-version 同约定。 */
export function parseBudgetVersion(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw invalidBudget();
  const version = parseInt(value, 10);
  if (!Number.isInteger(version) || version > MAX_BUDGET_VERSION) throw invalidBudget();
  return version;
}

export function parseBudgetDeletion(query: URLSearchParams, versionHeader: unknown): BudgetDeletion {
  return { cycle: parseBudgetQuery(query), expectedVersion: parseBudgetVersion(versionHeader) };
}

export function parseBudgetSetting(value: unknown): BudgetSetting {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidBudget();
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !BUDGET_WRITE_FIELDS.has(key))) throw invalidBudget();
  const { period, start, amount, expectedVersion } = body;
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) ||
    expectedVersion < 0 || expectedVersion > MAX_BUDGET_VERSION) throw invalidBudget();
  if (typeof amount !== 'string' || amount.trim() !== amount) throw invalidBudget();
  try {
    return {
      cycle: cycleOf(period, start),
      amountMinor: /^0(?:\.0{1,2})?$/.test(amount) ? 0n : parseEntryAmount(amount),
      expectedVersion,
    };
  } catch (error) {
    if (error instanceof LedgerValueError) throw invalidBudget();
    throw error;
  }
}
