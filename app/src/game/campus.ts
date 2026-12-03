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
export interface BuildingLayout {
  family: Family; level: number; tile: { x: number; y: number };
}
export interface Building extends BuildingLayout {
  id: string;
  /** 员工（同学）id；#131 之前为空。 */
  staff: string[];
  /** 每小时产币；#131 之前为 0。 */
  hourlyRate: number;
}
export const citizenAbilities = {
  cooking: '厨艺', knowledge: '学识', sports: '运动', social: '社交', handiwork: '动手',
} as const;
export type Ability = keyof typeof citizenAbilities;
export interface Citizen {
  id: string;
  templateKey: string;
  name: string;
  personality: string;
  abilities: Record<Ability, number>;
  favoriteFamily: Family;
  lines: string[];
  status: 'visitor' | 'resident';
  buildingId: string | null;
  matchScore: number | null;
  mood: 'happy' | 'neutral' | 'unhappy' | null;
}

export type CitizenAction =
  | { kind: 'invite'; id: string }
  | { kind: 'job'; id: string; buildingId: string | null }
  | { kind: 'collect' };

export interface CampusSnapshot {
  rulesVersion: string;
  businessDay: string;
  season: string;
  seasonScore: number;
  coins: number;
  land: { columns: number; rows: number };
  buildings: Building[];
  citizens: Citizen[];
  vault: { amount: number; cap: number } | null;
  quota: { used: number; limit: number };
  weather: CampusWeather | null;
  streakDays: number;
  exchange: { available: boolean; weekRemaining: number };
  seasonHistoryAvailable?: true;
  settledSeason?: SeasonRecord;
}
export interface SeasonRecord {
  season: string;
  buildings: BuildingLayout[];
  levelCounts: number[];
  buildingCount: number;
  highestLevel: number;
  score: number;
  buildingCoins: number;
  vaultCoins: number;
  budgetMet: boolean;
  pointsReward: number;
  pointsPending: boolean;
}
export interface SeasonPage { items: SeasonRecord[]; nextCursor: string | null }
export interface BuiltEntry { id?: string; direction: 'income' | 'expense'; amount: string; categoryName: string | null }
export interface Built { building: Building; entry: BuiltEntry }
export interface SyncResult { built: Built[]; landFull: boolean; campus: CampusSnapshot }

export const COLUMNS = 5;
export const ROWS = 6;
export const COINS_PER_POINT = 100;
const WEEKLY_EXCHANGE_LIMIT = { 'campus-v1': 20, 'campus-v2': 300 } as const;
const VAULT_CAP = 100;
const LEGACY_VAULT_CAP = 1000;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const date = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const invalid = () => new ApiError('INVALID_RESPONSE', '校园数据暂时无法核对，请重试');
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const score = (value: unknown): value is number => count(value) && value >= 1 && value <= 5;

function citizen(value: unknown): Citizen {
  if (!object(value) || !nonempty(value.id) || !nonempty(value.templateKey) || !nonempty(value.name) ||
    !nonempty(value.personality) || !object(value.abilities) ||
    typeof value.favoriteFamily !== 'string' || !Object.hasOwn(FAMILY_ART, value.favoriteFamily) ||
    !Array.isArray(value.lines) || !value.lines.every(nonempty) ||
    (value.status !== 'visitor' && value.status !== 'resident')) throw invalid();
  const { cooking, knowledge, sports, social, handiwork } = value.abilities;
  if (!score(cooking) || !score(knowledge) || !score(sports) || !score(social) || !score(handiwork)) throw invalid();
  const { buildingId, matchScore, mood } = value;
  let job: Pick<Citizen, 'buildingId' | 'matchScore' | 'mood'>;
  if (buildingId === null && matchScore === null && mood === null) job = { buildingId, matchScore, mood };
  else if (nonempty(buildingId) && value.status === 'resident' && score(matchScore) &&
    (mood === 'happy' || mood === 'neutral' || mood === 'unhappy')) job = { buildingId, matchScore, mood };
  else throw invalid();
  return {
    id: value.id, templateKey: value.templateKey, name: value.name, personality: value.personality,
    abilities: { cooking, knowledge, sports, social, handiwork }, favoriteFamily: value.favoriteFamily as Family,
    lines: value.lines, status: value.status, ...job,
  };
}

function parseCitizens(value: unknown): Citizen[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid();
  const citizens = value.map(citizen);
  if (new Set(citizens.map(item => item.id)).size !== citizens.length) throw invalid();
  return citizens;
}

// v2 暂停超额旧金库的新增产量，仍允许完整领取存量。
function vaultClaimLimit(cap: number, rulesVersion: string): number {
  return rulesVersion === 'campus-v2' && cap === VAULT_CAP ? LEGACY_VAULT_CAP : cap;
}

function parseVault(value: unknown, rulesVersion: string): CampusSnapshot['vault'] {
  if (value === undefined) return null;
  if (!object(value) || !count(value.amount) || !count(value.cap) || value.cap === 0 ||
    value.amount > vaultClaimLimit(value.cap, rulesVersion)) throw invalid();
  return { amount: value.amount, cap: value.cap };
}

function parseExchangeStatus(value: unknown, rulesVersion: keyof typeof WEEKLY_EXCHANGE_LIMIT): CampusSnapshot['exchange'] {
  if (value === undefined) return { available: false, weekRemaining: 0 };
  if (!object(value) || typeof value.available !== 'boolean' ||
    !count(value.weekRemaining) || value.weekRemaining > WEEKLY_EXCHANGE_LIMIT[rulesVersion]) throw invalid();
  return { available: value.available, weekRemaining: value.weekRemaining };
}

const isSeason = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const tileKey = ({ tile }: BuildingLayout) => tile.y * COLUMNS + tile.x;

function buildingLayout(value: unknown): BuildingLayout {
  if (!object(value) || typeof value.family !== 'string' || !Object.hasOwn(FAMILY_ART, value.family) ||
    !count(value.level) || value.level < 1 || value.level > 5 || !object(value.tile) ||
    !count(value.tile.x) || value.tile.x >= COLUMNS || !count(value.tile.y) || value.tile.y >= ROWS) throw invalid();
  return { family: value.family as Family, level: value.level, tile: { x: value.tile.x, y: value.tile.y } };
}

function building(value: unknown): Building {
  if (!object(value) || !nonempty(value.id)) throw invalid();
  // staff、hourlyRate 随 #131 才有值；缺省按空处理，有值则必须合法。
  const staff = value.staff ?? [];
  const hourlyRate = value.hourlyRate ?? 0;
  if (!Array.isArray(staff) || !staff.every(id => typeof id === 'string') ||
    typeof hourlyRate !== 'number' || !Number.isFinite(hourlyRate) || hourlyRate < 0) throw invalid();
  return {
    id: value.id, ...buildingLayout(value),
    staff: [...staff] as string[], hourlyRate,
  };
}

function seasonRecord(value: unknown): SeasonRecord {
  if (!object(value) || !isSeason(value.season) || !count(value.buildingCount) || value.buildingCount < 1 ||
    value.buildingCount > COLUMNS * ROWS || !Array.isArray(value.buildings) || value.buildings.length !== value.buildingCount ||
    !count(value.highestLevel) || !count(value.score) || !count(value.buildingCoins) || !count(value.vaultCoins) ||
    typeof value.budgetMet !== 'boolean' || !count(value.pointsReward) || typeof value.pointsPending !== 'boolean' ||
    (value.pointsPending && value.pointsReward === 0) || !Array.isArray(value.levelCounts) || value.levelCounts.length !== 5) throw invalid();
  const buildings = value.buildings.map(buildingLayout);
  const levelCounts = [1, 2, 3, 4, 5].map(level => buildings.filter(item => item.level === level).length);
  if (new Set(buildings.map(tileKey)).size !== buildings.length ||
    levelCounts.some((amount, index) => amount !== (value.levelCounts as unknown[])[index]) ||
    Math.max(...buildings.map(item => item.level)) !== value.highestLevel) throw invalid();
  return {
    season: value.season, buildings, levelCounts, buildingCount: value.buildingCount, highestLevel: value.highestLevel,
    score: value.score, buildingCoins: value.buildingCoins, vaultCoins: value.vaultCoins, budgetMet: value.budgetMet,
    pointsReward: value.pointsReward, pointsPending: value.pointsPending,
  };
}

export async function listCampusSeasons(api: ApiClient, cursor?: string, signal?: AbortSignal): Promise<SeasonPage> {
  const value = await api.get(cursor ? `/game/seasons?cursor=${encodeURIComponent(cursor)}` : '/game/seasons', { signal });
  if (!object(value) || !Array.isArray(value.items) || (value.nextCursor !== null && !isSeason(value.nextCursor))) throw invalid();
  const items = value.items.map(seasonRecord);
  let before = cursor;
  for (const item of items) {
    if (before && item.season >= before) throw invalid();
    before = item.season;
  }
  if (value.nextCursor !== null && (items.length === 0 || value.nextCursor !== before)) throw invalid();
  return { items, nextCursor: value.nextCursor };
}

export function parseCampus(value: unknown): CampusSnapshot {
  if (!object(value) || (value.rulesVersion !== 'campus-v1' && value.rulesVersion !== 'campus-v2') || !date(value.businessDay) ||
    !isSeason(value.season) ||
    !count(value.seasonScore) || !count(value.coins) || !count(value.streakDays) ||
    !object(value.land) || value.land.columns !== COLUMNS || value.land.rows !== ROWS ||
    !object(value.quota) || !count(value.quota.used) || !count(value.quota.limit) ||
    !Array.isArray(value.buildings) || value.buildings.length > COLUMNS * ROWS) throw invalid();
  const buildings = value.buildings.map(building);
  const tiles = new Set(buildings.map(tileKey));
  if (tiles.size !== buildings.length || new Set(buildings.map(item => item.id)).size !== buildings.length) throw invalid();
  const settledSeason = value.settledSeason == null ? undefined : seasonRecord(value.settledSeason);
  if (settledSeason && settledSeason.season >= value.season) throw invalid();
  return {
    rulesVersion: value.rulesVersion, businessDay: value.businessDay as string, season: value.season,
    seasonScore: value.seasonScore, coins: value.coins, streakDays: value.streakDays,
    land: { columns: COLUMNS, rows: ROWS }, buildings,
    citizens: parseCitizens(value.citizens), vault: parseVault(value.vault, value.rulesVersion),
    quota: { used: value.quota.used, limit: value.quota.limit },
    weather: typeof value.weather === 'string' && Object.hasOwn(campusWeather, value.weather)
      ? value.weather as CampusWeather : null,
    exchange: parseExchangeStatus(value.exchange, value.rulesVersion),
    ...(value.seasonHistoryAvailable === true && { seasonHistoryAvailable: true as const }),
    ...(settledSeason && { settledSeason }),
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

export async function submitCitizenAction(client: ApiClient, action: CitizenAction, key: string, signal: AbortSignal) {
  const options = { headers: { 'Idempotency-Key': key }, signal };
  if (action.kind === 'collect') {
    const result = await client.post<unknown>('/game/collect', undefined, options);
    if (!object(result) || !count(result.collected)) throw invalid();
    const campus = parseCampus(result.campus);
    if (campus.vault?.amount !== 0 || result.collected > vaultClaimLimit(campus.vault.cap, campus.rulesVersion)) throw invalid();
    return { kind: action.kind, campus, collected: result.collected } as const;
  }

  const path = `/game/citizens/${encodeURIComponent(action.id)}`;
  const result = action.kind === 'invite'
    ? await client.post<unknown>(`${path}/residence`, undefined, options)
    : await client.put<unknown>(`${path}/job`, { buildingId: action.buildingId }, options);
  if (!object(result)) throw invalid();
  const campus = parseCampus(result.campus);
  const updated = citizen(result.citizen);
  const saved = campus.citizens.find(item => item.id === action.id);
  if (updated.id !== action.id || saved?.status !== 'resident' || updated.status !== saved.status ||
    updated.buildingId !== saved.buildingId || (action.kind === 'job' && saved.buildingId !== action.buildingId)) throw invalid();
  return { kind: action.kind, campus, citizen: saved } as const;
}

export async function exchangeCampusCoins(client: ApiClient, points: number, key: string, signal: AbortSignal) {
  const result = await client.post<unknown>('/game/exchanges', { points }, { headers: { 'Idempotency-Key': key }, signal });
  if (!object(result) || result.points !== points || result.coinsSpent !== points * COINS_PER_POINT) throw invalid();
  const campus = parseCampus(result.campus);
  if (!campus.exchange.available || result.weekRemaining !== campus.exchange.weekRemaining) throw invalid();
  return { points, campus };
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
