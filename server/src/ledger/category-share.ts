import { formatMinorAmount } from './money.js';
import { LedgerProblem } from './ledger-problem.js';
import { resolveStatisticsPeriod } from './ledger-statistics.js';

export type CategoryDirection = 'income' | 'expense';

export interface CategoryShareQuery {
  // 报表导出支持任意区间（period='range'，此时没有 year/month）；分类接口 #75 仍只用 month/year。
  period: 'month' | 'year' | 'range';
  year?: number;
  month?: number;
  start: string;
  endInclusive: string;
  direction: CategoryDirection;
}

/** Raw aggregate row: one per category_id, NULL standing for unclassified. */
export interface CategoryShareRow {
  categoryId: string | null;
  name: string | null;
  amountMinor: string;
}

export interface CategoryShareItem {
  categoryId: string | null;
  name: string | null;
  amount: string;
  shareBps: number;
}

const queryFields = new Set(['period', 'year', 'month', 'direction']);
const CATEGORY_ID = /^[0-9a-f]{32}$/;
/** Entry amounts are strictly positive (Spec 03 §3.3), so a group sum can never be zero. */
const POSITIVE_MINOR = /^[1-9][0-9]*$/;
/** Share is expressed in basis points so the value is exact and never a float. */
const RATIO_SCALE = 10_000n;

const invalid = () => new LedgerProblem('INVALID_REQUEST');
const unexpected = (): never => {
  throw new Error('Unexpected category share result');
};

/**
 * Parse the original URL rather than a parsed query object: repeated keys and
 * unknown fields must be rejected, not collapsed silently. `direction` defaults
 * to expense; both numerator and denominator then use that single direction.
 */
export function parseCategoryShareQuery(url: string, now = new Date()): CategoryShareQuery {
  const queryStart = url.indexOf('?');
  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(queryStart < 0 ? '' : url.slice(queryStart + 1))) {
    if (!queryFields.has(name) || fields.has(name) || value === '' || value.trim() !== value) throw invalid();
    fields.set(name, value);
  }

  const rawPeriod = fields.get('period');
  if (rawPeriod !== 'month' && rawPeriod !== 'year') throw invalid();
  const period: 'month' | 'year' = rawPeriod;
  const direction = fields.get('direction') ?? 'expense';
  if (direction !== 'expense' && direction !== 'income') throw invalid();

  const resolved = resolveStatisticsPeriod(period, fields.get('year'), fields.get('month'), now);
  const base = {
    period, year: resolved.year, start: resolved.start, endInclusive: resolved.endInclusive,
    direction: direction as CategoryDirection,
  };
  return resolved.period === 'month' ? { ...base, month: resolved.month } : base;
}

function compare(
  a: { categoryId: string | null; amountMinor: bigint },
  b: { categoryId: string | null; amountMinor: bigint },
): number {
  if (a.amountMinor !== b.amountMinor) return a.amountMinor > b.amountMinor ? -1 : 1;
  if (a.categoryId === b.categoryId) return 0;
  // Same amount: unclassified goes last, then category id ascending.
  if (a.categoryId === null) return 1;
  if (b.categoryId === null) return -1;
  return a.categoryId < b.categoryId ? -1 : 1;
}

/**
 * Build the response from one aggregate result. The denominator is the sum of
 * the returned groups, so categories and total are consistent by construction;
 * rows whose shape the driver should never produce are treated as failures
 * instead of being coerced into zero.
 */
export function presentCategoryShare(query: CategoryShareQuery, rows: CategoryShareRow[]) {
  if (!Array.isArray(rows)) unexpected();

  const seen = new Set<string>();
  const groups: { categoryId: string | null; name: string | null; amountMinor: bigint }[] = [];
  let total = 0n;
  for (const row of rows) {
    const categoryId = row?.categoryId ?? null;
    if (categoryId !== null && (typeof categoryId !== 'string' || !CATEGORY_ID.test(categoryId))) unexpected();
    const key = categoryId ?? '';
    if (seen.has(key)) unexpected();
    seen.add(key);

    if (typeof row.amountMinor !== 'string' || !POSITIVE_MINOR.test(row.amountMinor)) unexpected();
    if (categoryId === null) {
      // Unclassified has no category entity; a name here means the join went wrong.
      if (row.name !== null) unexpected();
    } else if (typeof row.name !== 'string' || row.name.length === 0) {
      // A category id without its row means ownership or direction did not match.
      unexpected();
    }

    const amountMinor = BigInt(row.amountMinor);
    total += amountMinor;
    groups.push({ categoryId, name: categoryId === null ? null : row.name, amountMinor });
  }
  if (groups.length > 0 && total <= 0n) unexpected();

  groups.sort(compare);
  const categories: CategoryShareItem[] = groups.map((group) => ({
    categoryId: group.categoryId,
    name: group.name,
    amount: formatMinorAmount(group.amountMinor),
    shareBps: total === 0n ? 0 : Number((group.amountMinor * RATIO_SCALE) / total),
  }));

  return {
    period: query.period,
    year: query.year,
    ...(query.period === 'month' ? { month: query.month } : {}),
    start: query.start,
    endInclusive: query.endInclusive,
    direction: query.direction,
    total: formatMinorAmount(total),
    categories,
  };
}
