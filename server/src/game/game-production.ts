import { VAULT_CAP } from './game-rules.js';

const BASE_PER_JOB = [0, 6, 8, 10, 13, 16] as const;
const MATCH_PERCENT = [0, 80, 90, 100, 120, 150] as const;
const WEATHER_PERCENT = { sunny: 110, cloudy: 100, overcast: 100, rainy: 90 } as const;
export type Weather = keyof typeof WEATHER_PERCENT;
export const MILLI_PER_COIN = 1000n;
export const VAULT_CAP_MILLI = BigInt(VAULT_CAP) * MILLI_PER_COIN;
const MS_PER_HOUR = 3_600_000n;

export function weatherForBudget(budgetMinor: bigint | null, spentMinor: bigint): Weather {
  if (budgetMinor === null) return 'cloudy';
  if (spentMinor > budgetMinor) return 'rainy';
  return spentMinor * 5n < budgetMinor * 4n ? 'sunny' : 'overcast';
}

export function hourlyMilli(level: number, score: 1 | 2 | 3 | 4 | 5, weather: Weather): bigint {
  const base = BASE_PER_JOB[level];
  if (!base) throw new RangeError('INVALID_BUILDING_LEVEL');
  return BigInt(base * MATCH_PERCENT[score] * WEATHER_PERCENT[weather]) / 10n;
}

export function settleVault(vaultMilli: bigint, remainder: number | null, production: bigint) {
  // production 是每小时毫币数乘经过的毫秒数。保留整除余数，避免频繁读取降低产量。
  const total = BigInt(remainder ?? 0) + production;
  const amount = vaultMilli + total / MS_PER_HOUR;
  if (amount >= VAULT_CAP_MILLI) return { vaultMilli: VAULT_CAP_MILLI, vaultRemainder: null };
  return { vaultMilli: amount, vaultRemainder: Number(total % MS_PER_HOUR) || null };
}
