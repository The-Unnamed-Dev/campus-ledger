/**
 * #102 每日记账提醒的抽样规则。
 *
 * 只在 App 进程存活时按 5 分钟区间判断；每个区间独立按 5% 门槛决定是否发卡。
 * 抽样值由「账号 + 设备本地日 + 区间序号」派生，同一区间重复判断得到同一结果，
 * 因此不需要持久化随机状态，也能在验收时精确复现命中与不命中。
 */

export const DAILY_REMINDER_INTERVAL_MS = 5 * 60 * 1000;
export const DAILY_REMINDER_HIT_RATE = 0.05;

/** 设备本地自然日，格式 YYYY-MM-DD；跨时区时以设备时钟为准。 */
export function deviceLocalDay(instant: Date): string {
  const month = `${instant.getMonth() + 1}`.padStart(2, '0');
  const day = `${instant.getDate()}`.padStart(2, '0');
  return `${instant.getFullYear()}-${month}-${day}`;
}

/** 以 Unix 毫秒对齐的 5 分钟区间序号；本地时区偏移为整分钟，区间边界与本地时钟一致。 */
export function intervalBucket(instant: Date, intervalMs = DAILY_REMINDER_INTERVAL_MS): number {
  return Math.floor(instant.getTime() / intervalMs);
}

/** 下一个区间起点的毫秒时间戳。 */
export function nextIntervalStart(instant: Date, intervalMs = DAILY_REMINDER_INTERVAL_MS): number {
  return (intervalBucket(instant, intervalMs) + 1) * intervalMs;
}

/* eslint-disable no-bitwise -- 抽样哈希需要 32 位整数运算，保持跨平台结果一致 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mix32(value: number): number {
  let hash = value >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * 键控抽样：把种子映射到 [0, 1) 的均匀值。
 * 同一账号的同一天里，各区间取值互不相关；不同账号、不同自然日重新取值。
 */
/* eslint-enable no-bitwise */
export function dailyReminderDraw(seed: string): number {
  return mix32(fnv1a(seed)) / 0x1_0000_0000;
}

export function dailyReminderSeed(userId: string, day: string, bucket: number): string {
  return `${userId}:${day}:${bucket}`;
}

export type DailyReminderSkip = 'published' | 'recorded' | 'unverified' | 'missed';

export type DailyReminderDecision =
  | { publish: true }
  | { publish: false; reason: DailyReminderSkip };

/**
 * 判断本次区间能否进入发卡流程：当天已发卡、当天已入账或时间戳无法解析时阻止。
 * 与接口交接说明的「状态无法取得时跳过本次发布」一致。
 */
export function dailyReminderBlock(input: {
  now: Date;
  recordedAt?: string | null;
  publishedDay?: string | null;
}): Exclude<DailyReminderSkip, 'missed'> | undefined {
  const today = deviceLocalDay(input.now);
  if (input.publishedDay === today) return 'published';
  if (input.recordedAt) {
    const recorded = new Date(input.recordedAt);
    if (Number.isNaN(recorded.getTime())) return 'unverified';
    if (deviceLocalDay(recorded) === today) return 'recorded';
  }
  return undefined;
}

/** 完整判断：先看当天状态，再按 5% 门槛抽样。 */
export function decideDailyReminder(input: {
  now: Date;
  recordedAt?: string | null;
  publishedDay?: string | null;
  draw: number;
}): DailyReminderDecision {
  const blocked = dailyReminderBlock(input);
  if (blocked) return { publish: false, reason: blocked };
  if (!Number.isFinite(input.draw) || input.draw < 0 || input.draw >= DAILY_REMINDER_HIT_RATE) {
    return { publish: false, reason: 'missed' };
  }
  return { publish: true };
}
