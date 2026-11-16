import { reportLimitExceeded } from './report-errors.js';
import type { ReportQuery } from './report-query.js';

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;

/** Limits from Spec 06 §4. Row and byte limits are rechecked at the generation boundary. */
export const REPORT_LIMITS = Object.freeze({
  categoryRows: 1_000,
  categoryProbeRows: 1_001,
  excelRows: 1_050,
  fileBytes: 2 * 1024 * 1024,
  generationMs: 15_000,
  totalMs: 45_000,
  concurrentExports: 2,
  perUserExports: 1,
  workerHeapMb: 128,
});

export type ReportDirection = 'income' | 'expense';

export interface ReportTotals {
  income: string;
  expense: string;
  balance: string;
}

export interface ReportTrendRow extends ReportTotals {
  bucket: string;
}

export interface ReportCategoryRow {
  direction: ReportDirection;
  name: string;
  amount: string;
  directionTotal: string;
  shareBps: number;
}

export interface ReportModel {
  period: 'month' | 'year';
  year: number;
  month?: number;
  start: string;
  endInclusive: string;
  generatedAt: string;
  totals: ReportTotals;
  categories: ReportCategoryRow[];
  trend: ReportTrendRow[];
}

export interface ReportCategoryItem {
  name: string | null;
  amount: string;
  shareBps: number;
}

export interface ReportCategorySection {
  direction: ReportDirection;
  total: string;
  categories: ReportCategoryItem[];
}

interface StatisticsSnapshot {
  period: 'month' | 'year';
  year: number;
  month?: number;
  start: string;
  endInclusive: string;
  totals: ReportTotals;
  trend: ReportTrendRow[];
}

/** Summary sheet rows: title plus six labelled fields. Keep in sync with the writer. */
export const SUMMARY_ROWS = 7;

const DIRECTIONS: readonly ReportDirection[] = ['income', 'expense'];

export function reportFilename(query: ReportQuery): string {
  return query.period === 'month'
    ? `campus-ledger-report-${query.year}-${String(query.month).padStart(2, '0')}.xlsx`
    : `campus-ledger-report-${query.year}.xlsx`;
}

/** Basis points to a two-decimal percentage without floating-point arithmetic. */
export function formatSharePercent(shareBps: number): string {
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > 10_000) {
    throw new Error('Unexpected share basis points');
  }
  return `${Math.trunc(shareBps / 100)}.${String(shareBps % 100).padStart(2, '0')}%`;
}

export function excelRowCount(model: ReportModel): number {
  return SUMMARY_ROWS + 1 + model.categories.length + 1 + model.trend.length;
}

/**
 * Assemble the workbook model from one snapshot. Category identifiers never reach
 * the worker or the file; unclassified rows get the display label `未分类`.
 */
export function buildReportModel(
  query: ReportQuery,
  generatedAt: string,
  statistics: StatisticsSnapshot,
  sections: ReportCategorySection[],
): ReportModel {
  if (statistics.period !== query.period || statistics.start !== query.start ||
    statistics.endInclusive !== query.endInclusive || statistics.trend.length !== query.buckets.length) {
    throw new Error('Report snapshot does not match the requested period');
  }

  const byDirection = new Map<ReportDirection, ReportCategorySection>();
  for (const section of sections) {
    if (byDirection.has(section.direction)) throw new Error('Duplicate report category direction');
    byDirection.set(section.direction, section);
  }
  if (byDirection.size !== DIRECTIONS.length) throw new Error('Missing report category direction');

  const categories: ReportCategoryRow[] = [];
  for (const direction of DIRECTIONS) {
    const section = byDirection.get(direction)!;
    if (section.total !== statistics.totals[direction]) {
      throw new Error('Report category total does not match the summary');
    }
    for (const item of section.categories) {
      categories.push({
        direction,
        name: item.name ?? '未分类',
        amount: item.amount,
        directionTotal: section.total,
        shareBps: item.shareBps,
      });
    }
  }

  if (categories.length > REPORT_LIMITS.categoryRows) throw reportLimitExceeded();

  const trend = query.buckets.map((bucket, index) => {
    const row = statistics.trend[index];
    if (!row || row.bucket !== bucket) throw new Error('Unexpected report trend bucket');
    return { bucket: row.bucket, income: row.income, expense: row.expense, balance: row.balance };
  });

  const model: ReportModel = {
    period: query.period,
    year: query.year,
    ...(query.period === 'month' ? { month: query.month } : {}),
    start: query.start,
    endInclusive: query.endInclusive,
    generatedAt,
    totals: { ...statistics.totals },
    categories,
    trend,
  };
  if (excelRowCount(model) > REPORT_LIMITS.excelRows) throw reportLimitExceeded();
  return model;
}
