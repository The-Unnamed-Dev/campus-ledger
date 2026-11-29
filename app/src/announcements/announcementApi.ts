import type { ApiClient } from '../api/client';

export type AnnouncementMarker = { id: string; publishedAt: string };
export type Announcement = AnnouncementMarker & { title: string; body: string };
type AnnouncementPage<T> = { items: T[]; nextBefore: string | null };

const shanghaiOffset = 8 * 60 * 60 * 1000;

export function announcementCutoff(now: number) {
  const date = new Date(now + shanghaiOffset);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - 3, 1);
  const endOfMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  date.setUTCDate(Math.min(day, endOfMonth.getUTCDate()));
  return date.getTime() - shanghaiOffset;
}

export function recentAnnouncements<T extends AnnouncementMarker>(page: AnnouncementPage<T>, cutoff: number) {
  const items = page.items.filter(item => Date.parse(item.publishedAt) >= cutoff);
  return { items, nextBefore: items.length === page.items.length ? page.nextBefore : null };
}

export function listAnnouncements(client: ApiClient, before: string | null, signal: AbortSignal) {
  return client.get<AnnouncementPage<Announcement>>(`/announcements${cursorQuery(before)}`, { signal });
}

export function listAnnouncementMarkers(client: ApiClient, before: string | null, signal: AbortSignal) {
  return client.get<AnnouncementPage<AnnouncementMarker>>(`/announcements/markers${cursorQuery(before)}`, { signal });
}

function cursorQuery(before: string | null) {
  return before ? `?before=${encodeURIComponent(before)}` : '';
}
