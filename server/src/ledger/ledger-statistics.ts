import { businessDateAt, daysInMonth } from './business-date.js';
import { LedgerProblem } from './ledger-problem.js';
import { formatLedgerTotals, type LedgerMinorSums } from './ledger-totals.js';

type StatisticsSelection =
  | { period: 'month'; year: number; month: number; granularity: 'day' }
  | { period: 'year'; year: number; granularity: 'month' }
  // 报表导出支持任意业务日区间；统计接口（#74/#75）仍然只用 month/year。
  | { period: 'range'; granularity: 'day' | 'month' };

export type StatisticsPeriod = StatisticsSelection & {
  start: string;
  endInclusive: string;
  buckets: string[];
};

/**
 * 日历周期（月度/年度）的解析结果。`range` 不在此列，所以调用方可以放心访问 `year`/`month`；
 * 只有报表导出的自定义区间会用到 `period: 'range'`。
 */
export type CalendarStatisticsPeriod =
  | {
      period: 'month'; year: number; month: number; granularity: 'day';
      start: string; endInclusive: string; buckets: string[];
    }
  | {
      period: 'year'; year: number; granularity: 'month';
      start: string; endInclusive: string; buckets: string[];
    };

export interface StatisticsRow extends LedgerMinorSums { bucket: string }

const queryFields = new Set(['period', 'year', 'month', 'granularity']);
const invalid = () => new LedgerProblem('INVALID_REQUEST');
const pad = (value: number) => String(value).padStart(2, '0');

/** Parse the original query, retaining repeated keys and rejecting partial period selectors. */
export function parseStatisticsQuery(url: string, now = new Date()): StatisticsPeriod {
  const queryStart = url.indexOf('?');
  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(queryStart < 0 ? '' : url.slice(queryStart + 1))) {
    if (!queryFields.has(name) || fields.has(name) || value === '' || value.trim() !== value) throw invalid();
    fields.set(name, value);
  }
  const period = fields.get('period');
  if (period !== 'month' && period !== 'year') throw invalid();
  const granularity = period === 'month' ? 'day' : 'month';
  if (fields.has('granularity') && fields.get('granularity') !== granularity) throw invalid();
  return resolveStatisticsPeriod(period, fields.get('year'), fields.get('month'), now);
}

/**
 * Shared period resolution for the statistics entries (#74) and the category
 * breakdown (#75): both must agree on the current period, the accepted year
 * range and the inclusive last day, otherwise the two responses describe
 * different windows under the same query string.
 */
export function resolveStatisticsPeriod(period: 'month' | 'year', yearValue: string | undefined,
  monthValue: string | undefined, now = new Date()): CalendarStatisticsPeriod {
  let year = yearValue;
  let month = monthValue;
  if (period === 'year' && month !== undefined) throw invalid();
  if (year === undefined && month === undefined) {
    const today = businessDateAt(now);
    year = today.slice(0, 4);
    if (period === 'month') month = today.slice(5, 7);
  }
  if (year === undefined || !/^[1-9][0-9]{3}$/.test(year)) throw invalid();

  if (period === 'year') {
    return {
      period, year: Number(year), granularity: 'month',
      start: `${year}-01-01`, endInclusive: `${year}-12-31`,
      buckets: Array.from({ length: 12 }, (_, index) => `${year}-${pad(index + 1)}`),
    };
  }

  if (month === undefined || !/^(?:0?[1-9]|1[0-2])$/.test(month)) throw invalid();
  const length = daysInMonth(Number(year), Number(month));
  const prefix = `${year}-${pad(Number(month))}`;
  return {
    period, year: Number(year), month: Number(month), granularity: 'day',
    start: `${prefix}-01`, endInclusive: `${prefix}-${pad(length)}`,
    buckets: Array.from({ length }, (_, index) => `${prefix}-${pad(index + 1)}`),
  };
}

/** Both totals and trend are built from one bounded set of SQL aggregates. */
export function presentStatistics({ buckets, ...period }: StatisticsPeriod, rows: StatisticsRow[]) {
  const expected = new Set(buckets);
  const byBucket = new Map<string, StatisticsRow>();
  for (const row of rows) {
    if (!expected.has(row.bucket) || byBucket.has(row.bucket)) throw new Error('Unexpected statistics bucket');
    byBucket.set(row.bucket, row);
  }

  let income = 0n, expense = 0n;
  const trend = buckets.map((bucket) => {
    const row = byBucket.get(bucket);
    const bucketIncome = BigInt(row?.incomeMinor ?? '0');
    const bucketExpense = BigInt(row?.expenseMinor ?? '0');
    income += bucketIncome;
    expense += bucketExpense;
    return { bucket, ...formatLedgerTotals(bucketIncome, bucketExpense) };
  });
  return { ...period, totals: formatLedgerTotals(income, expense), trend };
}
