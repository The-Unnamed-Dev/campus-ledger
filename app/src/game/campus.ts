import { ApiClient, ApiError } from '../api/client';
import { FAMILY_ART } from './campusLayout';

// Spec 10 §12 快照与补建结果（#127 docs/api/issue-127-game-campus.md）。
export type Family = keyof typeof FAMILY_ART;
export const campusWeather = {
  sunny: { label: '晴', production: '产量 +10%' },
  cloudy: { label: '多云', production: '产量不变' },
  overcast: { label: '阴', production: '产量不变' },
  rainy: { label: '雨', production: '产量 −10%' },
} as const;
export type CampusWeather = keyof typeof campusWeather;
export interface Building {
  id: string; family: Family; level: number; tile: { x: number; y: number };
  /** 员工（同学）id；#131 之前为空。 */
  staff: string[];
  /** 每小时产币；#131 之前为 0。 */
  hourlyRate: number;
}
export interface CampusSnapshot {
  rulesVersion: string;
  businessDay: string;
  season: string;
  seasonScore: number;
  coins: number;
  land: { columns: number; rows: number };
  buildings: Building[];
  quota: { used: number; limit: number };
  weather: CampusWeather | null;
  streakDays: number;
  exchange: { available: boolean; weekRemaining: number };
}
export interface BuiltEntry { id?: string; direction: 'income' | 'expense'; amount: string; categoryName: string | null }
export interface Built { building: Building; entry: BuiltEntry }
export interface SyncResult { built: Built[]; landFull: boolean; campus: CampusSnapshot }

export const COLUMNS = 5;
export const ROWS = 6;
export const COINS_PER_POINT = 100;
const WEEKLY_EXCHANGE_LIMIT = 20;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const date = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const invalid = () => new ApiError('INVALID_RESPONSE', '校园数据暂时无法核对，请重试');

function parseExchangeStatus(value: unknown): CampusSnapshot['exchange'] {
  if (value === undefined) return { available: false, weekRemaining: 0 };
  if (!object(value) || typeof value.available !== 'boolean' ||
    !count(value.weekRemaining) || value.weekRemaining > WEEKLY_EXCHANGE_LIMIT) throw invalid();
  return { available: value.available, weekRemaining: value.weekRemaining };
}

function building(value: unknown): Building {
  if (!object(value) || typeof value.id !== 'string' || value.id.length === 0 ||
    typeof value.family !== 'string' || !Object.prototype.hasOwnProperty.call(FAMILY_ART, value.family) ||
    !count(value.level) || value.level < 1 || value.level > 5 || !object(value.tile) ||
    !count(value.tile.x) || value.tile.x >= COLUMNS || !count(value.tile.y) || value.tile.y >= ROWS) throw invalid();
  // staff、hourlyRate 随 #131 才有值；缺省按空处理，有值则必须合法。
  const staff = value.staff ?? [];
  const hourlyRate = value.hourlyRate ?? 0;
  if (!Array.isArray(staff) || !staff.every(id => typeof id === 'string') ||
    typeof hourlyRate !== 'number' || !Number.isFinite(hourlyRate) || hourlyRate < 0) throw invalid();
  return {
    id: value.id, family: value.family as Family, level: value.level, tile: { x: value.tile.x, y: value.tile.y },
    staff: [...staff] as string[], hourlyRate,
  };
}

export function parseCampus(value: unknown): CampusSnapshot {
  if (!object(value) || value.rulesVersion !== 'campus-v1' || !date(value.businessDay) ||
    typeof value.season !== 'string' || !/^\d{4}-\d{2}$/.test(value.season) ||
    !count(value.seasonScore) || !count(value.coins) || !count(value.streakDays) ||
    !object(value.land) || value.land.columns !== COLUMNS || value.land.rows !== ROWS ||
    !object(value.quota) || !count(value.quota.used) || !count(value.quota.limit) ||
    !Array.isArray(value.buildings) || value.buildings.length > COLUMNS * ROWS) throw invalid();
  const buildings = value.buildings.map(building);
  const tiles = new Set(buildings.map(item => item.tile.y * COLUMNS + item.tile.x));
  if (tiles.size !== buildings.length || new Set(buildings.map(item => item.id)).size !== buildings.length) throw invalid();
  return {
    rulesVersion: value.rulesVersion, businessDay: value.businessDay as string, season: value.season,
    seasonScore: value.seasonScore, coins: value.coins, streakDays: value.streakDays,
    land: { columns: COLUMNS, rows: ROWS }, buildings,
    quota: { used: value.quota.used, limit: value.quota.limit },
    weather: typeof value.weather === 'string' && Object.hasOwn(campusWeather, value.weather)
      ? value.weather as CampusWeather : null,
    exchange: parseExchangeStatus(value.exchange),
  };
}

export function parseSync(value: unknown): SyncResult {
  if (!object(value) || typeof value.landFull !== 'boolean' || !Array.isArray(value.built)) throw invalid();
  const campus = parseCampus(value.campus);
  const built = value.built.map(item => {
    if (!object(item) || !object(item.entry) || !['income', 'expense'].includes(String(item.entry.direction)) ||
      typeof item.entry.amount !== 'string' || !/^\d{1,13}\.\d{2}$/.test(item.entry.amount) ||
      !(item.entry.categoryName === null || typeof item.entry.categoryName === 'string')) throw invalid();
    const placed = building(item.building);
    // 本次新建的楼必须已在返回的快照里，否则动画会落在空地上。
    if (!campus.buildings.some(existing => existing.id === placed.id)) throw invalid();
    return { building: placed, entry: {
      ...(typeof item.entry.id === 'string' && item.entry.id ? { id: item.entry.id } : {}),
      direction: item.entry.direction as BuiltEntry['direction'], amount: item.entry.amount,
      categoryName: item.entry.categoryName as string | null,
    } };
  });
  return { built, landFull: value.landFull, campus };
}

/** 补建并取回完整快照；接口天然幂等，重复、并发调用安全。 */
export async function syncCampus(client: ApiClient, signal: AbortSignal) {
  return parseSync(await client.post<unknown>('/game/builds/sync', undefined, { signal }));
}

export async function exchangeCampusCoins(client: ApiClient, points: number, key: string, signal: AbortSignal) {
  const result = await client.post<unknown>('/game/exchanges', { points }, { headers: { 'Idempotency-Key': key }, signal });
  if (!object(result) || result.points !== points || result.coinsSpent !== points * COINS_PER_POINT) throw invalid();
  const campus = parseCampus(result.campus);
  if (!campus.exchange.available || result.weekRemaining !== campus.exchange.weekRemaining) throw invalid();
  return points;
}

export interface MergeResult { building: Building; campus: CampusSnapshot }
export interface DemolishResult { refunded: number; campus: CampusSnapshot }

/** 合成（#129 POST /game/merges）：两栋同种同级的楼；同一次操作的重试必须用原键。 */
export async function mergeBuildings(client: ApiClient, ids: [string, string], key: string, signal?: AbortSignal): Promise<MergeResult> {
  const value = await client.post<unknown>('/game/merges', { buildingIds: ids }, { headers: { 'Idempotency-Key': key }, signal });
  if (!object(value)) throw invalid();
  const campus = parseCampus(value.campus);
  const kept = building(value.building);
  // 合成后的楼必须在快照里，且是被合成的两栋之一（服务端保留行优先靠前的一栋）。
  if (!ids.includes(kept.id) || !campus.buildings.some(item => item.id === kept.id && item.level === kept.level)) throw invalid();
  return { building: kept, campus };
}

/** 拆除（#129 DELETE /game/buildings/{id}）：返还结算价值的一半。 */
export async function demolishBuilding(client: ApiClient, id: string, key: string, signal?: AbortSignal): Promise<DemolishResult> {
  const value = await client.delete<unknown>(`/game/buildings/${encodeURIComponent(id)}`, { headers: { 'Idempotency-Key': key }, signal });
  if (!object(value) || !count(value.refunded)) throw invalid();
  const campus = parseCampus(value.campus);
  if (campus.buildings.some(item => item.id === id)) throw invalid();
  return { refunded: value.refunded, campus };
}

/** 楼顶小标签：“餐饮 ¥12.5”，收入带加号。 */
export function entryLabel(entry: BuiltEntry) {
  const amount = entry.amount.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  return `${entry.categoryName ?? '未分类'} ${entry.direction === 'income' ? '+' : ''}¥${amount}`;
}

export function seasonLabel(season: string) {
  return `${Number(season.slice(5, 7))}月赛季`;
}

/** 预算和今日账单读不到时，仍可以用校园快照给出建造信息。 */
export function xiaoheLine(campus: CampusSnapshot, notice: 'quotaFull' | 'landFull' | null) {
  if (notice === 'landFull') return '校园 30 块地都盖满啦，腾出空地后今天还能补盖。';
  if (notice === 'quotaFull') return `今天的 ${campus.quota.limit} 栋楼已经盖满啦！这笔账照常记下，明天记账接着盖。`;
  if (campus.buildings.length === 0) return '记一笔账，校园里就会盖起第一栋楼。';
  const left = campus.quota.limit - campus.quota.used;
  return left > 0 ? `今天还能盖 ${left} 栋楼，记一笔就开工。` : '今天的楼盖满啦，明天记账继续盖。';
}
