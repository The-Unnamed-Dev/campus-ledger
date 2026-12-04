import type { CategoryIcon } from '../generated/prisma/client.js';

/** Spec 10 §2.3 规则版本；数值改动须同步 Spec 10 §10 并递增版本。 */
export const GAME_RULES_VERSION = 'campus-v2';
/** Spec 10 §3.2：固定 5 列 × 6 行。 */
export const LAND = { columns: 5, rows: 6 } as const;
/** Spec 10 §4.3：每个业务日最多建造 5 次。 */
export const DAILY_BUILD_LIMIT = 5;
export const INITIAL_COINS = 200n;
export const VAULT_CAP = 100;
export const COINS_PER_POINT = 100;
export const WEEKLY_EXCHANGE_LIMIT = 300;
/** Spec 10 §10 等级分，下标为等级。 */
const LEVEL_SCORE = [0, 1, 3, 8, 20, 50] as const;
export const MAX_BUILDING_LEVEL = 5;
const MERGE_COST = [0n, 0n, 50n, 150n, 400n, 1000n] as const;
const BUILDING_VALUE = [0n, 10n, 40n, 120n, 320n, 800n] as const;
const BUILDING_JOBS = [0, 1, 2, 2, 3, 4] as const;

export function jobsForLevel(level: number): number {
  const jobs = BUILDING_JOBS[level];
  if (!jobs) throw new RangeError('INVALID_BUILDING_LEVEL');
  return jobs;
}

export function mergeCost(targetLevel: number): bigint {
  const cost = MERGE_COST[targetLevel];
  if (!cost) throw new RangeError('INVALID_MERGE_LEVEL');
  return cost;
}

export function buildingValue(level: number): bigint {
  const value = BUILDING_VALUE[level];
  if (!value) throw new RangeError('INVALID_BUILDING_LEVEL');
  return value;
}

export function demolitionRefund(level: number): bigint {
  return buildingValue(level) / 2n;
}

/** 保留派工最早的员工，派工时刻相同用 id 固定顺序。 */
export function staffForLevel<T extends { id: string; assignedAt: Date | null }>(staff: readonly T[], level: number) {
  const jobs = jobsForLevel(level);
  const ordered = [...staff].sort((a, b) =>
    (a.assignedAt?.getTime() ?? Infinity) - (b.assignedAt?.getTime() ?? Infinity) || a.id.localeCompare(b.id),
  );
  return { kept: ordered.slice(0, jobs), released: ordered.slice(jobs) };
}

export const BUILDING_FAMILIES = [
  'canteen', 'bike_shed', 'store', 'library', 'court', 'dorm', 'clinic', 'bank', 'work_center', 'post', 'club',
] as const;
export type BuildingFamily = (typeof BUILDING_FAMILIES)[number];

/** Spec 10 §4.2：按分类图标决定楼种，未分类与 other 都是社团。 */
const FAMILY_BY_ICON: Record<CategoryIcon, BuildingFamily> = {
  food: 'canteen',
  transport: 'bike_shed',
  shopping: 'store',
  study: 'library',
  entertainment: 'court',
  housing: 'dorm',
  health: 'clinic',
  salary: 'bank',
  scholarship: 'work_center',
  gift: 'post',
  other: 'club',
};

export function familyOf(icon: CategoryIcon | null): BuildingFamily {
  return icon === null ? 'club' : FAMILY_BY_ICON[icon];
}

export interface Tile { x: number; y: number }

/** Spec 10 §3.3：按“行优先、从左到右”列出空格。 */
export function freeTiles(occupied: readonly { tileX: number; tileY: number }[]): Tile[] {
  const taken = new Set(occupied.map(({ tileX, tileY }) => `${tileX},${tileY}`));
  const free: Tile[] = [];
  for (let y = 0; y < LAND.rows; y += 1) {
    for (let x = 0; x < LAND.columns; x += 1) {
      if (!taken.has(`${x},${y}`)) free.push({ x, y });
    }
  }
  return free;
}

/** 业务日在 Asia/Shanghai（固定 UTC+8，无夏令时）对应的 UTC 半开区间。 */
export function businessDayBounds(day: string): { start: Date; end: Date } {
  const start = new Date(`${day}T00:00:00+08:00`);
  if (Number.isNaN(start.getTime())) throw new RangeError('INVALID_BUSINESS_DAY');
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

/** 将上海业务日换成该周周一的 MySQL DATE，不使用本机时区。 */
export function exchangeWeekStart(day: string): Date {
  const monday = new Date(`${day}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday;
}

/** Spec 10 §2.2：赛季 = 自然月。 */
export function seasonOf(day: string): string {
  return day.slice(0, 7);
}

export function seasonScore(levels: readonly number[]): number {
  return levels.reduce((sum, level) => sum + (LEVEL_SCORE[level] ?? 0), 0);
}

export function seasonReward(score: number): number {
  if (score >= 250) return 40;
  if (score >= 100) return 20;
  return score >= 30 ? 10 : 0;
}
