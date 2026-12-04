import { ApiClient, ApiError } from '../api/client';

export type TaskKind = 'import' | 'ai' | 'checkin';
export type Task = { kind: TaskKind; reward: string; state: 'incomplete' | 'pending' | 'completed' };
export interface EngagementSummary {
  businessDay: string;
  serverNow: string;
  nextResetAt: string;
  rulesVersion: string;
  trackingStartedOn: string;
  account: { balance: string; reserved: string; available: string; version: number };
  tasks: Task[];
  recordTask?: Omit<Task, 'kind'> & { kind: 'record' };
  streak: { currentDays: number; lastActivityDay: string | null };
}
export interface PointItem {
  id: string; sequence: string; businessDay: string; createdAt: string;
  reason: string; delta: string; balanceAfter: string;
  aiPurpose?: 'classification' | 'question';
  taskPurpose?: 'record';
}
export interface PointPage {
  items: PointItem[]; nextCursor: string | null;
  snapshot: { accountVersion: number; balance: string; lastSequence: string };
}
export interface ImportReward {
  batchId: string;
  businessDay: string | null;
  rulesVersion: string | null;
  state: 'pending' | 'granted' | 'not_granted' | 'unavailable';
  reward: string | null;
  rewardEntryId: string | null;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const invalid = () => new ApiError('INVALID_RESPONSE', '积分数据暂时无法核对，请重试');

export function parseImportReward(value: unknown, batchId: string): ImportReward {
  if (!object(value) || value.batchId !== batchId || !/^[a-f0-9]{32}$/.test(batchId) ||
    !['pending', 'granted', 'not_granted', 'unavailable'].includes(String(value.state))) throw invalid();
  if (value.businessDay !== null && !date(value.businessDay)) throw invalid();
  if (value.rulesVersion !== null && value.rulesVersion !== 'points-v1') throw invalid();
  if (value.state !== 'unavailable' && (!date(value.businessDay) || value.rulesVersion !== 'points-v1')) throw invalid();
  if (value.state === 'granted') {
    if (!integer(value.reward) || value.reward === '0' || typeof value.rewardEntryId !== 'string' || !/^[a-f0-9]{32}$/.test(value.rewardEntryId)) throw invalid();
  } else if (value.rewardEntryId !== null || value.reward !== (value.state === 'not_granted' ? '0' : null)) throw invalid();
  return value as unknown as ImportReward;
}

export async function loadImportReward(client: ApiClient, batchId: string, signal: AbortSignal): Promise<ImportReward> {
  return parseImportReward(await client.get<unknown>(`/engagement/imports/${batchId}`, { signal }), batchId);
}

export function parseSummary(value: unknown): EngagementSummary {
  if (!object(value) || !date(value.businessDay) || !date(value.trackingStartedOn) || value.rulesVersion !== 'points-v1' ||
    !timestamp(value.serverNow) || !timestamp(value.nextResetAt) || Date.parse(value.nextResetAt) <= Date.parse(value.serverNow) ||
    !object(value.account) || !integer(value.account.balance) || !integer(value.account.reserved) || !integer(value.account.available) ||
    BigInt(value.account.balance) - BigInt(value.account.reserved) !== BigInt(value.account.available) || !count(value.account.version) ||
    !object(value.streak) || !count(value.streak.currentDays) || (value.streak.lastActivityDay !== null && !date(value.streak.lastActivityDay)) ||
    !Array.isArray(value.tasks) || value.tasks.length !== 3 || !value.tasks.every(task => object(task) &&
      ['import', 'ai', 'checkin'].includes(String(task.kind)) && ['incomplete', 'pending', 'completed'].includes(String(task.state)) && integer(task.reward)) ||
    new Set(value.tasks.map(task => task.kind)).size !== 3) throw invalid();
  const record = value.recordTask;
  if (record !== undefined && (!object(record) || record.kind !== 'record' || !integer(record.reward) ||
    !['incomplete', 'pending', 'completed'].includes(String(record.state)))) throw invalid();
  return value as unknown as EngagementSummary;
}

export function parsePointPage(value: unknown): PointPage {
  if (!object(value) || !object(value.snapshot) || !count(value.snapshot.accountVersion) ||
    !integer(value.snapshot.balance) || !integer(value.snapshot.lastSequence) ||
    !(value.nextCursor === null || (typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && value.nextCursor.length <= 1024)) ||
    !Array.isArray(value.items) || value.items.length > 100 || !value.items.every(item => object(item) &&
      typeof item.id === 'string' && /^[a-f0-9]{32}$/.test(item.id) && integer(item.sequence) && item.sequence !== '0' &&
      date(item.businessDay) && timestamp(item.createdAt) &&
      ['checkin', 'import', 'ai', 'ai_cost', 'streak', 'campus_exchange', 'campus_season'].includes(String(item.reason)) &&
      (item.taskPurpose === undefined || (item.reason === 'import' && item.taskPurpose === 'record')) &&
      (item.aiPurpose === undefined || (item.reason === 'ai_cost' &&
        (item.aiPurpose === 'classification' || item.aiPurpose === 'question'))) &&
      typeof item.delta === 'string' && /^-?[1-9][0-9]{0,18}$/.test(item.delta) &&
      BigInt(item.delta) >= -9223372036854775807n && BigInt(item.delta) <= 9223372036854775807n && integer(item.balanceAfter))) throw invalid();
  const page = value as unknown as PointPage;
  if (page.items.some((item, index) => BigInt(item.sequence) > BigInt(page.snapshot.lastSequence) ||
    (index > 0 && BigInt(item.sequence) >= BigInt(page.items[index - 1].sequence)))) throw invalid();
  return page;
}

export async function loadSummary(client: ApiClient, signal: AbortSignal) {
  return parseSummary(await client.get<unknown>('/engagement/summary', { signal }));
}
export async function loadPoints(client: ApiClient, signal: AbortSignal, cursor?: string) {
  return parsePointPage(await client.get<unknown>(`/engagement/points/entries?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {
    signal, headers: { 'X-Points-Entry-Reasons': 'campus_season' },
  }));
}
