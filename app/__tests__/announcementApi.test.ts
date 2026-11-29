import { announcementCutoff, recentAnnouncements } from '../src/announcements/announcementApi';

test('近三个月按北京时间在月末截断，包含截止时刻', () => {
  const cutoff = announcementCutoff(Date.parse('2026-05-31T04:30:00Z'));
  expect(new Date(cutoff).toISOString()).toBe('2026-02-28T04:30:00.000Z');
  const item = (id: string, publishedAt: number) => ({
    id, publishedAt: new Date(publishedAt).toISOString(), title: '公告', body: '正文',
  });
  const boundary = item('boundary', cutoff);
  const page = { items: [item('new', cutoff + 1), boundary, item('old', cutoff - 1)], nextBefore: 'old' };
  expect(recentAnnouncements(page, cutoff)).toEqual({ items: page.items.slice(0, 2), nextBefore: null });
  expect(recentAnnouncements({ items: [boundary], nextBefore: 'boundary' }, cutoff))
    .toEqual({ items: [boundary], nextBefore: 'boundary' });
});
