import type { SessionManager } from '../auth/session';
import { readReminderPreferences, type ReminderPreferences } from './reminderApi';

/**
 * 当前账号的提醒偏好缓存。设置页读取或保存后写入，每日记账调度只读缓存，
 * 避免每个 5 分钟区间都额外请求一次偏好。切换账号后旧账号的值不再命中。
 */
let cached: { userId: string; value: ReminderPreferences } | undefined;

export function cacheReminderPreferences(userId: string, value: ReminderPreferences) {
  cached = { userId, value };
}

export function cachedReminderPreferences(userId: string) {
  return cached?.userId === userId ? cached.value : undefined;
}

/** 读取服务端偏好并写入缓存；会话失效或请求失败时返回 undefined，由调用方跳过。 */
export async function loadReminderPreferences(
  manager: Pick<SessionManager, 'scope'>,
  userId: string,
) {
  const scope = manager.scope();
  const value = await readReminderPreferences(scope.client, scope.signal);
  if (scope.current()) cacheReminderPreferences(userId, value);
  return value;
}
