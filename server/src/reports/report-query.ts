import { resolveStatisticsPeriod } from '../ledger/ledger-statistics.js';
import { invalidReportRequest, reportLimitExceeded } from './report-errors.js';
import { REPORT_FORMATS, type ReportFormat } from './report-model.js';

const queryFields = new Set(['format', 'period', 'year', 'month', 'from', 'to']);

/** 单次导出允许的最长业务日区间（三年）：再长就超过表格行数上限。 */
export const MAX_RANGE_DAYS = 1095;
/** 区间不超过一个季度时按日分桶，更长按月分桶，保证表格行数与可读性。 */
const DAILY_BUCKET_MAX_DAYS = 92;

export interface ReportQuery {
  format: ReportFormat;
  period: 'month' | 'year' | 'range';
  year?: number;
  month?: number;
  granularity: 'day' | 'month';
  start: string;
  endInclusive: string;
  buckets: string[];
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** 业务日转「距 1970-01-01 的天数」，同时拒绝 2026-02-30 这类会被 Date 自动进位的日期。 */
function dayNumber(value: string): number {
  const match = DATE.exec(value);
  if (!match) throw invalidReportRequest();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const stamp = Date.UTC(year, month - 1, day);
  const at = new Date(stamp);
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) {
    throw invalidReportRequest();
  }
  return Math.round(stamp / DAY_MS);
}

function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** 任意区间的起止日与分桶：短区间按日，长区间按月。 */
function resolveBusinessRange(
  from: string,
  to: string,
): Pick<ReportQuery, 'granularity' | 'start' | 'endInclusive' | 'buckets'> {
  const startDay = dayNumber(from);
  const endDay = dayNumber(to);
  if (endDay < startDay) throw invalidReportRequest();
  const days = endDay - startDay + 1;
  if (days > MAX_RANGE_DAYS) throw reportLimitExceeded();

  if (days <= DAILY_BUCKET_MAX_DAYS) {
    return {
      granularity: 'day',
      start: isoDay(startDay),
      endInclusive: isoDay(endDay),
      buckets: Array.from({ length: days }, (_, index) => isoDay(startDay + index)),
    };
  }

  const first = new Date(startDay * DAY_MS);
  const last = new Date(endDay * DAY_MS);
  const endYear = last.getUTCFullYear();
  const endMonth = last.getUTCMonth() + 1;
  const buckets: string[] = [];
  let year = first.getUTCFullYear();
  let month = first.getUTCMonth() + 1;
  while (year < endYear || (year === endYear && month <= endMonth)) {
    buckets.push(`${year}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return { granularity: 'month', start: isoDay(startDay), endInclusive: isoDay(endDay), buckets };
}

/**
 * Parse the raw URL so repeated/unknown/empty keys are rejected instead of being
 * collapsed by the framework. Two shapes are accepted:
 *
 * - `from` + `to`：任意业务日区间（导出「自定义时间段」用），必须成对出现且不能与 period/year/month 混用；
 * - `period=month|year`：保留原有月度/年度导出，周期解析与 #74/#75 共用。
 */
export function parseReportQuery(url: string, now = new Date()): ReportQuery {
  const queryStart = url.indexOf('?');
  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(queryStart < 0 ? '' : url.slice(queryStart + 1))) {
    if (!queryFields.has(name) || fields.has(name) || value === '' || value.trim() !== value) {
      throw invalidReportRequest();
    }
    fields.set(name, value);
  }

  const format = fields.get('format');
  if (!REPORT_FORMATS.includes(format as ReportFormat)) throw invalidReportRequest();

  const from = fields.get('from');
  const to = fields.get('to');
  if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined) throw invalidReportRequest();
    if (fields.has('period') || fields.has('year') || fields.has('month')) throw invalidReportRequest();
    return { format: format as ReportFormat, period: 'range', ...resolveBusinessRange(from, to) };
  }

  const period = fields.get('period');
  if (period !== 'month' && period !== 'year') throw invalidReportRequest();

  const resolved = resolveStatisticsPeriod(period, fields.get('year'), fields.get('month'), now);
  return {
    format: format as ReportFormat,
    period: resolved.period,
    year: resolved.year,
    ...(resolved.period === 'month' ? { month: resolved.month } : {}),
    granularity: resolved.granularity,
    start: resolved.start,
    endInclusive: resolved.endInclusive,
    buckets: resolved.buckets,
  };
}
