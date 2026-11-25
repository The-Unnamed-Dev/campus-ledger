import type { SessionManager } from '../auth/session';
import {
  notificationStatus, publishDailyCard, publishedDailyCardDay, readDailyLedgerStatus,
  startDailyReminderTicker, stopDailyReminderTicker, subscribeDailyReminderTick,
  type DailyCardResult, type NotificationStatus,
} from './androidNotification';
import {
  DAILY_REMINDER_INTERVAL_MS, dailyReminderBlock, dailyReminderDraw, dailyReminderSeed,
  decideDailyReminder, deviceLocalDay, intervalBucket,
} from './dailyReminderPolicy';
import { cachedReminderPreferences, loadReminderPreferences } from './reminderPreferences';
import type { ReminderPreferences } from './reminderApi';

export const DAILY_CARD_TITLE = '每日记账';
export const DAILY_CARD_TEXT = '今天的收支，记一笔吧。';
type Manager = Pick<SessionManager, 'scope'>;
type Status = { lastRecordedAt: string | null };

export interface DailyReminderOptions {
  userId: string;
  baseUrl: string;
  token: string;
  manager: Manager;
  now?: () => Date;
  draw?: (seed: string) => number;
  intervalMs?: number;
  subscribeTick?: (callback: () => void) => () => void;
  startTicker?: (intervalMs: number, baseUrl: string, token: string) => Promise<void>;
  stopTicker?: () => Promise<void>;
  readPublishedDay?: () => Promise<string | null>;
  notification?: () => Promise<NotificationStatus>;
  readPreferences?: () => ReminderPreferences | undefined;
  loadPreferences?: () => Promise<ReminderPreferences | undefined>;
  readStatus?: () => Promise<Status>;
  publish?: (card: { day: string; title: string; text: string }) => Promise<DailyCardResult>;
}

/**
 * #102 每日记账调度。
 *
 * 只在 App 进程存活时运行：对齐 5 分钟区间边界判断，错过的区间不补抽。
 * 每次判断先读当前账号的入账状态，当天已入账即停止当天抽取；否则按 5% 抽样，
 * 命中后再核对一次入账状态，通过后交给原生侧发卡。当天成功发卡后不再抽取。
 */
export function startDailyReminder(options: DailyReminderOptions): () => void {
  const {
    userId, baseUrl, token, manager,
    now = () => new Date(),
    draw = dailyReminderDraw,
    intervalMs = DAILY_REMINDER_INTERVAL_MS,
    subscribeTick = subscribeDailyReminderTick,
    startTicker = startDailyReminderTicker,
    stopTicker = stopDailyReminderTicker,
    readPublishedDay = publishedDailyCardDay,
    notification = notificationStatus,
    readPreferences = () => cachedReminderPreferences(userId),
    loadPreferences = () => loadReminderPreferences(manager, userId).catch(() => undefined),
    readStatus = readDailyLedgerStatus,
    publish = (card) => publishDailyCard(card.day, card.title, card.text),
  } = options;

  let stopped = false;
  let running = false;
  let publishedDay: string | null | undefined;
  let recordedDay: string | undefined;
  let preferences: ReminderPreferences | undefined;

  const stop = () => {
    stopped = true;
    unsubscribe();
    stopTicker().catch(() => undefined);
  };

  async function runOnce() {
    const at = now();
    const today = deviceLocalDay(at);
    if (recordedDay === today) return;
    if (publishedDay === undefined) {
      publishedDay = await readPublishedDay().catch(() => null);
    }
    if (publishedDay === today) return;
    const status = await notification().catch(() => 'unavailable' as const);
    if (status !== 'ready') return;

    // 设置页保存后会更新缓存；缓存缺失时才请求一次。
    preferences = readPreferences() ?? preferences ?? await loadPreferences();
    if (!preferences?.dailyLedgerEnabled) return;

    let scope: ReturnType<Manager['scope']>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }

    const ledger = await readStatus();
    if (!scope.current()) return;
    const decision = decideDailyReminder({
      now: at,
      recordedAt: ledger.lastRecordedAt,
      publishedDay,
      draw: draw(dailyReminderSeed(userId, today, intervalBucket(at, intervalMs))),
    });
    if (!decision.publish) {
      if (decision.reason === 'recorded') recordedDay = today;
      return;
    }

    // 发布前复查：命中到发卡之间可能已经完成入账。
    const latest = await readStatus();
    if (!scope.current() || stopped) return;
    const block = dailyReminderBlock({ now: at, recordedAt: latest.lastRecordedAt, publishedDay });
    if (block) {
      if (block === 'recorded') recordedDay = today;
      return;
    }

    const result = await publish({ day: today, title: DAILY_CARD_TITLE, text: DAILY_CARD_TEXT });
    if (result.published || result.reason === 'duplicate') publishedDay = today;
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      await runOnce();
    } catch {
      // 状态不可用或网络失败：跳过本次区间，不补抽，等待下一个边界。
    } finally {
      running = false;
    }
  }

  // 原生定时器只在进程存活且未被冻结时唤醒；错过的区间不会补发。
  const unsubscribe = subscribeTick(() => {
    tick().catch(() => undefined);
  });
  startTicker(intervalMs, baseUrl, token).catch(() => undefined);
  return stop;
}
