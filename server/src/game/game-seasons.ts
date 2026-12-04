import { budgetPeriodKey, readSpentMinor } from '../budgets/budget-progress.js';
import type { BudgetCycle } from '../budgets/budget-input.js';
import type { GameBuilding, GameSeason, Prisma } from '../generated/prisma/client.js';
import { businessMonthBounds } from '../ledger/business-date.js';
import { weatherForBudget } from './game-production.js';
import { buildingValue, MAX_BUILDING_LEVEL, seasonReward, seasonScore } from './game-rules.js';

export async function monthlyBudget(tx: Prisma.TransactionClient, userId: string, cycle: BudgetCycle) {
  const budget = await tx.budget.findUnique({
    where: { userId_period_startOn: budgetPeriodKey(userId, cycle) }, select: { amountMinor: true },
  });
  const amount = budget?.amountMinor ?? null;
  const spent = budget ? await readSpentMinor(tx, userId, cycle) : 0n;
  return { met: amount !== null && spent <= amount, weather: weatherForBudget(amount, spent) };
}

export function seasonCycle(season: string): BudgetCycle {
  const { start, endExclusive } = businessMonthBounds(season);
  if (!endExclusive) throw new RangeError('INVALID_SEASON_END');
  return { period: 'month', start, end: endExclusive };
}

export function seasonRecord(buildings: readonly Pick<GameBuilding, 'family' | 'level' | 'tileX' | 'tileY'>[], budgetMet: boolean) {
  const levelCounts = Array<number>(MAX_BUILDING_LEVEL).fill(0);
  let coins = 0n;
  let highestLevel = 0;
  const layout = buildings.map(({ family, level, tileX, tileY }) => {
    coins += buildingValue(level);
    levelCounts[level - 1] = levelCounts[level - 1]! + 1;
    highestLevel = Math.max(highestLevel, level);
    return { family, level, tile: { x: tileX, y: tileY } };
  });
  const score = seasonScore(buildings.map(({ level }) => level));
  return {
    buildings: layout, levelCounts, buildingCount: buildings.length, highestLevel, score,
    buildingCoins: Number(budgetMet ? coins * 6n / 5n : coins), budgetMet, pointsReward: seasonReward(score),
  };
}

export function presentSeason(record: GameSeason) {
  const { season, buildings, levelCounts, buildingCount, highestLevel, score, buildingCoins, vaultCoins,
    budgetMet, pointsReward, pointsGrantedAt, settledAt } = record;
  return {
    season, buildings, levelCounts, buildingCount, highestLevel, score, buildingCoins, vaultCoins,
    budgetMet, pointsReward, pointsPending: pointsReward > 0 && pointsGrantedAt === null,
    settledAt: settledAt.toISOString(),
  };
}
