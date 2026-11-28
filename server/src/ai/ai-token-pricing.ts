import { Injectable } from '@nestjs/common';
import { businessDateAt, LEDGER_BUSINESS_TIME_ZONE } from '../ledger/business-date.js';
import { AI_MODEL } from './ai-model-credentials.js';

const NANOS_PER_YUAN = 1_000_000_000n;
const NANOS_PER_POINT = NANOS_PER_YUAN / 100n;
const MAX_RATE = 1_000_000;
const MAX_DAILY_BUDGET = 1_000_000n * NANOS_PER_YUAN;

// The two annual holiday schedules are maintained locally. Deployment can extend future years.
const holidayRanges: ReadonlyArray<readonly [string, string]> = [
  ['2026-01-01', '2026-01-03'], ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'], ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'], ['2026-09-25', '2026-09-27'], ['2026-10-01', '2026-10-07'],
  ['2027-01-01', '2027-01-03'], ['2027-02-05', '2027-02-13'],
  ['2027-04-03', '2027-04-05'], ['2027-05-01', '2027-05-05'],
  ['2027-06-09', '2027-06-09'], ['2027-09-15', '2027-09-15'], ['2027-10-01', '2027-10-07'],
];
const localHour = new Intl.DateTimeFormat('en-GB', { timeZone: LEDGER_BUSINESS_TIME_ZONE, hour: 'numeric', hourCycle: 'h23' });

export interface AiTokenRates {
  // Nanoyuan per token. For example ¥0.06 per million tokens is 60 nanoyuan per token.
  readonly cached: number;
  readonly uncached: number;
  readonly output: number;
}

export interface AiPricingSnapshot {
  readonly version: string;
  readonly rates: AiTokenRates;
}

/** Management may provide a versioned price for the model at the time it is claimed. */
@Injectable()
export class AiTokenPricing {
  resolve(_model: string, _at: Date): AiPricingSnapshot | undefined | Promise<AiPricingSnapshot | undefined> {
    return undefined;
  }
}

export function defaultTokenPrice(model: string, at: Date): AiPricingSnapshot | undefined {
  if (model !== AI_MODEL) return;
  const day = businessDateAt(at);
  const weekday = new Date(`${day}T00:00:00.000Z`).getUTCDay();
  const hour = Number(localHour.format(at));
  const holiday = holidayRanges.some(([first, last]) => first <= day && day <= last) ||
    (process.env.AI_MODEL_OFF_PEAK_DATES ?? '').split(',').includes(day);
  const peak = weekday >= 1 && weekday <= 5 && !holiday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  return peak
    ? { version: 'deepseek-v41-cny-2026-11-27-peak', rates: { cached: 60, uncached: 3000, output: 12000 } }
    : { version: 'deepseek-v41-cny-2026-11-27-off-peak', rates: { cached: 30, uncached: 1500, output: 6000 } };
}

export function validRates(rates: AiTokenRates): boolean {
  return [rates.cached, rates.uncached, rates.output].every(value =>
    Number.isInteger(value) && value >= 0 && value <= MAX_RATE);
}

export function projectCostRates(): AiTokenRates | undefined {
  // A separate local estimate. The public peak tariff is a conservative initial reference.
  const value = process.env.AI_MODEL_PROJECT_COST_NANOS;
  if (value === undefined) return { cached: 40, uncached: 2000, output: 8000 };
  const match = /^(\d{1,7}),(\d{1,7}),(\d{1,7})$/.exec(value);
  if (!match) return;
  const rates = { cached: Number(match[1]), uncached: Number(match[2]), output: Number(match[3]) };
  if (validRates(rates) && rates.uncached > 0 && rates.output > 0) return rates;
}

export function projectDailyBudget(): bigint | undefined {
  const value = process.env.AI_MODEL_DAILY_BUDGET_YUAN;
  if (value === undefined) return;
  const match = /^(\d{1,7})(?:\.(\d{1,9}))?$/.exec(value);
  if (!match?.[1]) return;
  const budget = BigInt(match[1]) * NANOS_PER_YUAN + BigInt((match[2] ?? '').padEnd(9, '0'));
  if (budget > 0n && budget <= MAX_DAILY_BUDGET) return budget;
}

export function tokenPrice(rates: AiTokenRates, input: number, cached: number, output: number): bigint {
  return BigInt(input - cached) * BigInt(rates.uncached) + BigInt(cached) * BigInt(rates.cached) +
    BigInt(output) * BigInt(rates.output);
}

export function pointsForCost(nanoyuan: bigint): bigint {
  return (nanoyuan + NANOS_PER_POINT - 1n) / NANOS_PER_POINT;
}
