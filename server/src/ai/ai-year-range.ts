
import { parseBusinessDate } from '../ledger/business-date.js';
import { invalidAiRequest } from './ai-input.js';

export interface BillDateRange { startOn: string; endOn: string }

export function selectBillDates(allowed: readonly number[], requested?: BillDateRange, invalidRequest = invalidAiRequest) {
  if (requested !== undefined) {
    let startOn: string;
    let endOn: string;
    try {
      startOn = parseBusinessDate(requested.startOn);
      endOn = parseBusinessDate(requested.endOn);
    } catch {
      throw invalidRequest();
    }
    if (startOn.length !== 10 || endOn.length !== 10 || startOn > endOn) throw invalidRequest();
    const first = Number(startOn.slice(0, 4));
    const last = Number(endOn.slice(0, 4));
    const dateRange = { startOn, endOn };
    return { years: Array.from({ length: last - first + 1 }, (_, offset) => first + offset),
      ranges: [dateRange], dateRange };
  }
  const ranges: BillDateRange[] = [];
  let previous: number | undefined;
  for (const year of allowed) {
    const endOn = `${year}-12-31`;
    const last = ranges.at(-1);
    if (last && previous !== undefined && year === previous + 1) last.endOn = endOn;
    else ranges.push({ startOn: `${year}-01-01`, endOn });
    previous = year;
  }
  return { years: allowed, ranges, dateRange: null };
}
