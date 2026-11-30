import type { SessionManager } from '../auth/session';

type RecentEntry = { id: string; current: () => boolean };

// 只在本次前台会话中记住最后一笔已确认的手工记账，供首页首次同步时核对。
const entries = new WeakMap<SessionManager, RecentEntry>();

export function rememberCampusEntry(manager: SessionManager, id: string | undefined, current: () => boolean) {
  if (id) entries.set(manager, { id, current });
}

export function recentCampusEntry(manager: SessionManager): RecentEntry | undefined {
  const entry = entries.get(manager);
  if (entry?.current()) return entry;
  entries.delete(manager);
}

export function clearCampusEntry(manager: SessionManager, entry: RecentEntry) {
  if (entries.get(manager) === entry) entries.delete(manager);
}
