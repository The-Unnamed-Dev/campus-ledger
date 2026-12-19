import * as Keychain from 'react-native-keychain';
import { reminderGroupTitles, type ReminderGroup } from './reminderApi';

const groups = Object.keys(reminderGroupTitles) as ReminderGroup[];
const service = (userId: string, group: ReminderGroup) => `campus-ledger.reminder-deferral.${userId}.${group}`;

export interface LocalDeferral {
  day: string;
  ids: string[];
}

const BUSINESS_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function parseLocalDeferral(raw: string): LocalDeferral | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 兼容旧版写入的纯日期字符串（如 "2026-12-19"），升级当天直接忽略避免锁死整组。
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as { day?: unknown; ids?: unknown };
  if (typeof candidate.day !== 'string' || !BUSINESS_DAY_PATTERN.test(candidate.day)) return undefined;
  if (!Array.isArray(candidate.ids) || candidate.ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    return undefined;
  }
  const ids = Array.from(new Set(candidate.ids as string[]));
  if (ids.length === 0) return undefined;
  return { day: candidate.day, ids };
}

export async function readLocalDeferrals(userId: string) {
  return Promise.all(groups.map(async (group) => {
    try {
      const value = await Keychain.getGenericPassword({ service: service(userId, group) });
      return [group, value ? parseLocalDeferral(value.password) : undefined] as const;
    } catch {
      return [group, undefined] as const;
    }
  }));
}

const writeQueues = new Map<string, Promise<unknown>>();

export async function recordLocalDeferral(
  userId: string,
  group: ReminderGroup,
  day: string,
  ids: readonly string[],
): Promise<LocalDeferral | undefined> {
  const unique = Array.from(new Set(ids.filter((id) => id.length > 0)));
  if (unique.length === 0) return undefined;
  const key = service(userId, group);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(async () => {
    // 读取抛错时向上抛出，避免静默覆盖 Keychain 中当天已有的其他推迟 ID。
    const value = await Keychain.getGenericPassword({ service: key });
    const existing = value ? parseLocalDeferral(value.password) : undefined;
    const merged = existing && existing.day === day
      ? Array.from(new Set([...existing.ids, ...unique]))
      : unique;
    const next: LocalDeferral = { day, ids: merged };
    await Keychain.setGenericPassword('business-day', JSON.stringify(next), {
      service: key,
      storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
      securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    return next;
  });
  writeQueues.set(key, task);
  try {
    return await task;
  } finally {
    if (writeQueues.get(key) === task) writeQueues.delete(key);
  }
}
