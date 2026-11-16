import { resolveStatisticsPeriod } from '../ledger/ledger-statistics.js';
import { invalidReportRequest } from './report-errors.js';
import { REPORT_FORMATS, type ReportFormat } from './report-model.js';

const queryFields = new Set(['format', 'period', 'year', 'month']);

export interface ReportQuery {
  format: ReportFormat;
  period: 'month' | 'year';
  year: number;
  month?: number;
  granularity: 'day' | 'month';
  start: string;
  endInclusive: string;
  buckets: string[];
}

/**
 * Parse the raw URL so repeated/unknown/empty keys are rejected instead of being
 * collapsed by the framework. Period resolution is shared with #74/#75; only the
 * export whitelist (`format`, `period`, `year`, `month`) is accepted here.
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
