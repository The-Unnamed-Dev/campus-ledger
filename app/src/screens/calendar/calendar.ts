// #72: canonical business-day arithmetic, independent of device time zone.
export type Direction = 'income' | 'expense';
export type CalendarQuery = { month: string; from?: string; to?: string; direction?: Direction };
export type CalendarSelection = CalendarQuery & { date: string };
export type Day = { date: string; inRange: boolean; income: string | null; expense: string | null; balance: string | null };
export type CalendarView = { month: string; totals: { income: string; expense: string; balance: string }; days: Day[] };
export const PICKER_MIN = '2000-01-01';
export const PICKER_MAX = '2099-12-31';
export const weekdays = ['一', '二', '三', '四', '五', '六', '日'];

export function monthLength(month: string): number {
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5));
  return m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
}
export function validMonth(value: string): boolean {
  return value.length === 7 && /^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/.test(value);
}
export function validDate(value: string): boolean {
  return value.length === 10 && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) && validMonth(value.slice(0, 7)) && Number(value.slice(8)) >= 1 && Number(value.slice(8)) <= monthLength(value.slice(0, 7));
}
export function shiftMonth(month: string, amount: number): string | undefined {
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + amount;
  if (index < 1000 * 12 || index > 9999 * 12 + 11) { return undefined; }
  return `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, '0')}`;
}
export function shiftDay(date: string, amount: number): string | undefined {
  // UTC is used only for civil arithmetic, never to interpret a stored business day locally.
  const result = new Date(Date.parse(`${date}T00:00:00Z`) + amount * 86400000).toISOString().slice(0, 10);
  return validDate(result) ? result : undefined;
}
export function monthDays(month: string): string[] {
  return Array.from({ length: monthLength(month) }, (_, n) => `${month}-${String(n + 1).padStart(2, '0')}`);
}
export function leadingDays(month: string): number {
  return (new Date(`${month}-01T00:00:00Z`).getUTCDay() + 6) % 7;
}
export function monthTitle(month: string): string { return `${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`; }
export function dateTitle(date: string): string {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return `${date.slice(0, 4)}年${Number(date.slice(5, 7))}月${Number(date.slice(8))}日 星期${weekdays[weekday]}`;
}
export function queryPath(query: CalendarQuery): string {
  const params = [`month=${encodeURIComponent(query.month)}`];
  for (const field of ['from', 'to', 'direction'] as const) {
    if (query[field] !== undefined) { params.push(`${field}=${encodeURIComponent(query[field])}`); }
  }
  return `/ledger/calendar?${params.join('&')}`;
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const amount = (v: unknown, signed = false): v is string => typeof v === 'string' && v.trim() === v && (signed ? /^-?(0|[1-9][0-9]*)\.[0-9]{2}$/ : /^(0|[1-9][0-9]*)\.[0-9]{2}$/).test(v);

// Validate the response against the requested scope. Never fabricate zeros for malformed/old APIs.
export function asCalendarView(value: unknown, query: CalendarQuery): CalendarView {
  if (!object(value) || value.month !== query.month || !object(value.totals) || !object(value.filters) || !Array.isArray(value.days)) { throw new Error('Invalid calendar response'); }
  for (const field of ['from', 'to', 'direction'] as const) {
    if (value.filters[field] !== (query[field] ?? null)) { throw new Error('Unexpected calendar filter'); }
  }
  const totals = value.totals;
  if (!amount(totals.income) || !amount(totals.expense) || !amount(totals.balance, true)) { throw new Error('Invalid calendar totals'); }
  const dates = monthDays(query.month);
  if (value.days.length !== dates.length) { throw new Error('Incomplete calendar'); }
  const days = value.days.map((day: unknown, i: number): Day => {
    const date = dates[i], inRange = (!query.from || date >= query.from) && (!query.to || date < query.to);
    if (!object(day) || day.date !== date || day.inRange !== inRange) { throw new Error('Unexpected calendar date'); }
    if (inRange) {
      if (!amount(day.income) || !amount(day.expense) || !amount(day.balance, true)) { throw new Error('Invalid day amounts'); }
      return { date, inRange, income: day.income, expense: day.expense, balance: day.balance };
    }
    if (day.income !== null || day.expense !== null || day.balance !== null) { throw new Error('Unexpected excluded amounts'); }
    return { date, inRange, income: null, expense: null, balance: null };
  });
  return { month: query.month, totals: { income: totals.income, expense: totals.expense, balance: totals.balance }, days };
}
