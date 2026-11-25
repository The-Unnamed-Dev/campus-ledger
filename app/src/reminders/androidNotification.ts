import { DeviceEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';

export type NotificationStatus = 'ready' | 'permission_required' | 'app_blocked' | 'channel_blocked' | 'unavailable';

export type DailyCardResult = { published: boolean; reason: string };

type LedgerReminderBridge = {
  getStatus: () => Promise<NotificationStatus>;
  openSettings: () => Promise<void>;
  sendTest: () => Promise<void>;
  publishDailyCard: (day: string, title: string, text: string) => Promise<DailyCardResult>;
  getDailyCardDay: () => Promise<string | null>;
  startTicker: (intervalMs: number, baseUrl: string, token: string) => Promise<void>;
  stopTicker: () => Promise<void>;
  readDailyLedgerStatus: () => Promise<{ lastRecordedAt: string | null }>;
};

/** 原生定时器每次按区间边界发出的事件名。 */
export const DAILY_REMINDER_TICK = 'dailyLedgerReminderTick';

function bridge(): LedgerReminderBridge | undefined {
  return Platform.OS === 'android' ? NativeModules.LedgerReminder as LedgerReminderBridge | undefined : undefined;
}

export async function notificationStatus(): Promise<NotificationStatus> {
  return await bridge()?.getStatus() ?? 'unavailable';
}

export async function requestNotificationPermission(): Promise<void> {
  if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  }
}

export async function openNotificationSettings(): Promise<void> {
  const native = bridge();
  if (!native) throw new Error('系统通知设置不可用');
  await native.openSettings();
}

export async function sendTestNotification(): Promise<void> {
  const native = bridge();
  if (!native) throw new Error('测试通知不可用');
  await native.sendTest();
}

/**
 * 发布每日记账卡片。防重名额由原生侧按「同一设备当天一张」原子占用，
 * 跨进程重启保留；发布异常时原生侧释放名额，下次区间可以重试。
 */
export async function publishDailyCard(day: string, title: string, text: string): Promise<DailyCardResult> {
  const native = bridge();
  if (!native) return { published: false, reason: 'unavailable' };
  return await native.publishDailyCard(day, title, text);
}

/** 读取原生侧记录的最近一次发卡日期，供启动时跳过当天已发卡的设备。 */
export async function publishedDailyCardDay(): Promise<string | null> {
  return await bridge()?.getDailyCardDay() ?? null;
}

/**
 * 启动原生区间定时器。RN 的 JS 定时器在 App 退到后台时会被暂停，
 * 只有原生 HandlerThread 才能在进程存活、未被冻结时继续按 5 分钟唤醒。
 */
export function startDailyReminderTicker(intervalMs: number, baseUrl: string, token: string): Promise<void> {
  const native = bridge();
  if (!native) return Promise.resolve();
  return native.startTicker(intervalMs, baseUrl, token);
}

/**
 * 当前账号最近一次成功入账的时间。请求由原生侧发出：App 在后台时
 * RN 不会把 fetch 的回调投递给 JS，只有原生请求才能拿到结果。
 */
export function readDailyLedgerStatus(): Promise<{ lastRecordedAt: string | null }> {
  const native = bridge();
  if (!native) return Promise.reject(new Error('入账状态不可用'));
  return native.readDailyLedgerStatus();
}

export function stopDailyReminderTicker(): Promise<void> {
  const native = bridge();
  if (!native) return Promise.resolve();
  return native.stopTicker();
}

export function subscribeDailyReminderTick(callback: () => void): () => void {
  const subscription = DeviceEventEmitter.addListener(DAILY_REMINDER_TICK, callback);
  return () => subscription.remove();
}
