import type { ApiClient } from '../src/api/client';
import type { SessionManager } from '../src/auth/session';
import type { DailyCardResult, NotificationStatus } from '../src/reminders/androidNotification';
import type { ReminderPreferences } from '../src/reminders/reminderApi';
import { startDailyReminder, type DailyReminderOptions } from '../src/reminders/dailyReminderScheduler';

const enabled: ReminderPreferences = {
  dailyLedgerEnabled: true,
  budgetEnabled: true,
  subscriptionEnabled: true,
  plannedExpenseEnabled: true,
  plannedExpenseLeadDays: 3,
  customBudgetPercent: null,
  subscriptionLeadDays: 3,
  version: 1,
};

const disabled: ReminderPreferences = { ...enabled, dailyLedgerEnabled: false };

const localDay = (year: number, month: number, day: number, hour = 12, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second);

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** 模拟原生定时器：只在启动后按 5 分钟边界向 JS 发一次 tick。 */
function createTicker(start: Date) {
  const interval = 5 * 60 * 1000;
  let current = start.getTime();
  let listener: (() => void) | undefined;
  let started = false;
  let next = (Math.floor(current / interval) + 1) * interval + 1000;
  return {
    now: () => new Date(current),
    subscribeTick: (callback: () => void) => {
      listener = callback;
      return () => {
        if (listener === callback) listener = undefined;
      };
    },
    startTicker: async () => { started = true; },
    stopTicker: async () => { started = false; listener = undefined; },
    async advance(ms: number) {
      const target = current + ms;
      while (next <= target) {
        current = next;
        if (started && listener) {
          listener();
          await flush();
          await flush();
        }
        next += interval;
      }
      current = target;
    },
  };
}

function setup(start: Date, overrides: Partial<DailyReminderOptions> = {}) {
  const timer = createTicker(start);
  const readStatus = jest.fn(async () => ({ lastRecordedAt: null as string | null }));
  const publish = jest.fn(async (): Promise<DailyCardResult> => ({ published: true, reason: 'published' }));
  const draw = jest.fn(() => 0.01);
  const scope = {
    client: {} as ApiClient,
    signal: new AbortController().signal,
    current: () => true,
    token: 'token',
  };
  const manager = { scope: () => scope } as Pick<SessionManager, 'scope'>;
  const stop = startDailyReminder({
    userId: 'owner-a',
    baseUrl: 'http://10.0.2.2:8080',
    token: 'token',
    manager,
    now: timer.now,
    subscribeTick: timer.subscribeTick,
    startTicker: timer.startTicker,
    stopTicker: timer.stopTicker,
    readPreferences: () => enabled,
    readPublishedDay: async () => null,
    notification: async (): Promise<NotificationStatus> => 'ready',
    ...overrides,
    draw: overrides.draw ?? draw,
    readStatus: overrides.readStatus ?? readStatus,
    publish: overrides.publish ?? publish,
  });
  return {
    stop,
    timer,
    readStatus: overrides.readStatus ?? readStatus,
    publish: overrides.publish ?? publish,
    draw: overrides.draw ?? draw,
  };
}

const recordedToday = (now: Date) => now.toISOString();

test('未启用每日记账时不请求入账状态，也不发布', async () => {
  const { timer, readStatus, publish } = setup(localDay(2026, 11, 25), {
    readPreferences: () => disabled,
  });
  await timer.advance(10 * 60 * 1000);
  expect(readStatus).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test('当天已入账后停止当天抽取，不再重复请求状态', async () => {
  const now = localDay(2026, 11, 25, 12, 0);
  const { timer, readStatus, publish } = setup(now, {
    readStatus: jest.fn(async () => ({ lastRecordedAt: recordedToday(now) })),
  });
  await timer.advance(30 * 60 * 1000);
  expect(readStatus).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
});

test('命中后按设备本地日发布一张，当天不再抽取', async () => {
  const { timer, readStatus, publish, draw } = setup(localDay(2026, 11, 25, 12, 0));
  await timer.advance(30 * 60 * 1000);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith({ day: '2026-11-25', title: '每日记账', text: '今天的收支，记一笔吧。' });
  // 一次判断内含发布前复查，之后当天不再请求状态。
  expect(readStatus).toHaveBeenCalledTimes(2);
  expect(draw).toHaveBeenCalledTimes(1);
});

test('命中后发布前已完成入账时跳过发布，并停止当天抽取', async () => {
  const now = localDay(2026, 11, 25, 12, 0);
  const readStatus = jest.fn()
    .mockResolvedValueOnce({ lastRecordedAt: null })
    .mockResolvedValue({ lastRecordedAt: recordedToday(now) });
  const { timer, publish } = setup(now, { readStatus });
  await timer.advance(30 * 60 * 1000);
  expect(readStatus).toHaveBeenCalledTimes(2);
  expect(publish).not.toHaveBeenCalled();
});

test('未命中时每个 5 分钟区间只判断一次', async () => {
  const now = localDay(2026, 11, 25, 12, 0);
  const { timer, readStatus, publish, draw } = setup(now, { draw: jest.fn(() => 0.5) });
  await timer.advance(26 * 60 * 1000);
  // 12:05:01、12:10:01、12:15:01、12:20:01、12:25:01 共 5 个区间。
  expect(draw).toHaveBeenCalledTimes(5);
  expect(readStatus).toHaveBeenCalledTimes(5);
  expect(publish).not.toHaveBeenCalled();
});

test('通知权限关闭时不发卡，也不查询入账状态', async () => {
  const { timer, readStatus, publish } = setup(localDay(2026, 11, 25), {
    notification: async () => 'permission_required',
  });
  await timer.advance(10 * 60 * 1000);
  expect(readStatus).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test('进程重启后当天已发过卡时不再发布', async () => {
  const { timer, readStatus, publish } = setup(localDay(2026, 11, 25), {
    readPublishedDay: async () => '2026-11-25',
  });
  await timer.advance(10 * 60 * 1000);
  expect(readStatus).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test('跨过本地午夜后重新按条件判断', async () => {
  const { timer, publish } = setup(localDay(2026, 11, 25, 23, 57, 30), {
    readPublishedDay: async () => '2026-11-25',
  });
  await timer.advance(5 * 60 * 1000);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ day: '2026-11-26' }));
});

test('入账状态请求失败时跳过本次区间，下个区间继续', async () => {
  const readStatus = jest.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ lastRecordedAt: null });
  const { timer, publish } = setup(localDay(2026, 11, 25, 12, 0), { readStatus });
  await timer.advance(11 * 60 * 1000);
  expect(readStatus).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenCalledTimes(1);
});

test('停止后不再判断或发布', async () => {
  const { timer, readStatus, publish, stop } = setup(localDay(2026, 11, 25));
  stop();
  await timer.advance(30 * 60 * 1000);
  expect(readStatus).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});
