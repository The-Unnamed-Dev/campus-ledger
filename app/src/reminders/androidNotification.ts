import { NativeModules, PermissionsAndroid, Platform } from 'react-native';

export type NotificationStatus = 'ready' | 'permission_required' | 'app_blocked' | 'channel_blocked' | 'unavailable';

type LedgerReminderBridge = {
  getStatus: () => Promise<NotificationStatus>;
  openSettings: () => Promise<void>;
  sendTest: () => Promise<void>;
};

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
