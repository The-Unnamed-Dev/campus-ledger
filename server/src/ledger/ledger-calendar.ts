import type { LedgerDirection } from './create-entry.dto.js';
import { businessDateAt, businessMonthBounds, daysInMonth, parseBusinessDate, type BusinessMonthBounds } from './business-date.js';
import { LedgerProblem } from './ledger-problem.js';
import { LedgerValueError } from './ledger-value.error.js';
import { formatLedgerTotals, type LedgerMinorSums } from './ledger-totals.js';

export interface CalendarQuery {
  readonly month: string;
  readonly bounds: BusinessMonthBounds;
  readonly from?: string;
  readonly to?: string;
  readonly direction?: LedgerDirection;
}
export interface CalendarRow extends LedgerMinorSums { date: string }

const fields = new Set(['month', 'from', 'to', 'direction']);

/** Parse original members so duplicates, empty values and forged ownership cannot disappear in a query parser. */
export function parseCalendarQuery(url: string, now = new Date()): CalendarQuery {
  const values = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '')) {
    if (!fields.has(name) || values.has(name) || value === '' || value.trim() !== value) throw new LedgerProblem('INVALID_REQUEST');
    values.set(name, value);
  }
  try {
    const month = values.get('month') ?? businessDateAt(now).slice(0, 7);
    const bounds = businessMonthBounds(month);
    const from = values.has('from') ? parseBusinessDate(values.get('from')) : undefined;
    const to = values.has('to') ? parseBusinessDate(values.get('to')) : undefined;
    if (from !== undefined && to !== undefined && from >= to) throw new LedgerProblem('INVALID_BUSINESS_DATE');
    const direction = values.get('direction');
    if (direction !== undefined && direction !== 'income' && direction !== 'expense') throw new LedgerProblem('INVALID_DIRECTION');
    return { month, bounds, from, to, direction };
  } catch (error) {
    if (error instanceof LedgerValueError) throw new LedgerProblem(error.code);
    throw error;
  }
}

/** Membership uses canonical business-day strings, never a machine-local Date or an out-of-range successor day. */
const inRange = (date: string, query: CalendarQuery) =>
  (query.from === undefined || date >= query.from) && (query.to === undefined || date < query.to);

function minor(value: string): bigint {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) throw new Error('Invalid calendar aggregate');
  return BigInt(value);
}

/** At most 31 SQL aggregate rows. Totals come from these same rows, not a second independently timed read. */
export function presentCalendar(query: CalendarQuery, rows: CalendarRow[]) {
  const days = Array.from({ length: daysInMonth(Number(query.month.slice(0, 4)), Number(query.month.slice(5))) },
    (_, index) => `${query.month}-${String(index + 1).padStart(2, '0')}`);
  if (rows.length > days.length) throw new Error('Too many calendar aggregates');
  const expected = new Set(days), byDay = new Map<string, { income: bigint; expense: bigint }>();
  let income = 0n, expense = 0n;
  for (const row of rows) {
    if (!expected.has(row.date) || !inRange(row.date, query) || byDay.has(row.date)) throw new Error('Unexpected calendar day');
    const sums = { income: minor(row.incomeMinor), expense: minor(row.expenseMinor) };
    if (query.direction === 'income' && sums.expense !== 0n || query.direction === 'expense' && sums.income !== 0n) {
      throw new Error('Unexpected calendar direction');
    }
    byDay.set(row.date, sums); income += sums.income; expense += sums.expense;
  }
  return {
    month: query.month,
    filters: { from: query.from ?? null, to: query.to ?? null, direction: query.direction ?? null },
    totals: formatLedgerTotals(income, expense),
    days: days.map((date) => {
      if (!inRange(date, query)) return { date, inRange: false, income: null, expense: null, balance: null };
      const sums = byDay.get(date);
      return { date, inRange: true, ...formatLedgerTotals(sums?.income ?? 0n, sums?.expense ?? 0n) };
    }),
  };
}
