import { shiftDay, validDate } from '../calendar/calendar';

/** #73: business-day bounds; the maximum stored day has no representable exclusive successor. */
export function dailyBounds(date: string): { from: string; to?: string } | undefined {
  if (!validDate(date)) { return undefined; }
  if (date === '9999-12-31') { return { from: date }; }
  return { from: date, to: shiftDay(date, 1) };
}
