import { VAULT_CAP } from './game-rules.js';

const BASE_PER_JOB = [0, 6, 8, 10, 13, 16] as const;
const BASE_EMPTY = [0, 4, 5, 6, 8, 10] as const;
const MATCH_PERCENT = [0, 80, 90, 100, 120, 150] as const;
const WEATHER_PERCENT = { sunny: 110, cloudy: 100, overcast: 100, rainy: 90 } as const;
export type Weather = keyof typeof WEATHER_PERCENT;
export const MILLI_PER_COIN = 1000n;
export const VAULT_CAP_MILLI = BigInt(VAULT_CAP) * MILLI_PER_COIN;
export const LEGACY_VAULT_CAP_MILLI = 1000n * MILLI_PER_COIN;
const MS_PER_HOUR = 3_600_000n;

export function weatherForBudget(budgetMinor: bigint | null, spentMinor: bigint): Weather {
  if (budgetMinor === null) return 'cloudy';
  if (spentMinor > budgetMinor) return 'rainy';
  return spentMinor * 5n < budgetMinor * 4n ? 'sunny' : 'overcast';
}

export function hourlyMilli(level: number, score: 1 | 2 | 3 | 4 | 5 | null, weather: Weather): bigint {
  const base = score === null ? BASE_EMPTY[level] : BASE_PER_JOB[level];
  if (!base) throw new RangeError('INVALID_BUILDING_LEVEL');
  const match = score === null ? 100 : MATCH_PERCENT[score];
  return BigInt(base * match * WEATHER_PERCENT[weather]) / 10n;
}

export function settleVault(vaultMilli: bigint, remainder: number | null, production: bigint, cap = VAULT_CAP_MILLI) {
  // 切到 100 币上限后，超额存量保持可领取，期间不再产币。
  if (vaultMilli >= cap) return { vaultMilli, vaultRemainder: null };
  // production 是每小时毫币数乘经过的毫秒数。保留整除余数，避免频繁读取降低产量。
  const total = BigInt(remainder ?? 0) + production;
  const amount = vaultMilli + total / MS_PER_HOUR;
  if (amount >= cap) return { vaultMilli: cap, vaultRemainder: null };
  return { vaultMilli: amount, vaultRemainder: Number(total % MS_PER_HOUR) || null };
}
