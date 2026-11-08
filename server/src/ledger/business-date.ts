import { LedgerValueError } from './ledger-value.error.js';

const DATE_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const MONTH_PATTERN = /^([0-9]{4})-([0-9]{2})$/;

export const LEDGER_BUSINESS_TIME_ZONE = 'Asia/Shanghai' as const;

export type BusinessMonthBounds =
  | { start: string; endExclusive: string; endInclusive?: never }
  | { start: '9999-12-01'; endInclusive: '9999-12-31'; endExclusive?: never };

function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return leapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function invalid(): never {
  throw new LedgerValueError('INVALID_BUSINESS_DATE');
}

export function parseBusinessDate(value: unknown): string {
  if (typeof value !== 'string') return invalid();
  const match = DATE_PATTERN.exec(value);
  if (!match) return invalid();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return invalid();
  return value;
}

/**
 * 快速记账使用固定业务时区推导“今天”，不读取进程或数据库的本地时区。
 */
export function businessDateAt(instant: Date): string {
  if (Number.isNaN(instant.getTime())) return invalid();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LEDGER_BUSINESS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((value) => value.type === type)?.value ?? invalid();
  return parseBusinessDate(`${part('year')}-${part('month')}-${part('day')}`);
}

export function businessMonthBounds(value: unknown): BusinessMonthBounds {
  if (typeof value !== 'string') return invalid();
  const match = MONTH_PATTERN.exec(value);
  if (!match) return invalid();
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1000 || month < 1 || month > 12) return invalid();
  const start = `${match[1]}-${match[2]}-01`;
  if (year === 9999 && month === 12) return { start: '9999-12-01', endInclusive: '9999-12-31' };
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return { start, endExclusive: `${nextYear.toString().padStart(4, '0')}-${nextMonth.toString().padStart(2, '0')}-01` };
}
