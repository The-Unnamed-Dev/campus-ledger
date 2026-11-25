import {
  DAILY_REMINDER_HIT_RATE, dailyReminderDraw, dailyReminderSeed,
  decideDailyReminder, deviceLocalDay, intervalBucket,
} from '../src/reminders/dailyReminderPolicy';

const localDay = (year: number, month: number, day: number, hour = 12, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second);

test('设备本地自然日在午夜切换，跨时区不受 UTC 影响', () => {
  expect(deviceLocalDay(localDay(2026, 11, 25, 23, 59, 59))).toBe('2026-11-25');
  expect(deviceLocalDay(localDay(2026, 11, 26, 0, 0, 1))).toBe('2026-11-26');
});

test('5 分钟区间按 Unix 毫秒对齐，同一区间序号相同', () => {
  expect(intervalBucket(localDay(2026, 11, 25, 12, 0, 1)))
    .toBe(intervalBucket(localDay(2026, 11, 25, 12, 4, 59)));
  expect(intervalBucket(localDay(2026, 11, 25, 12, 5, 0)))
    .toBe(intervalBucket(localDay(2026, 11, 25, 12, 0, 0)) + 1);
});

test('每个账号每天每个区间只抽取一次，同一区间重复判断结果相同', () => {
  const bucket = intervalBucket(localDay(2026, 11, 25, 12, 3));
  const first = dailyReminderDraw(dailyReminderSeed('owner-a', '2026-11-25', bucket));
  const again = dailyReminderDraw(dailyReminderSeed('owner-a', '2026-11-25', bucket));
  const next = dailyReminderDraw(dailyReminderSeed('owner-a', '2026-11-25', bucket + 1));
  expect(again).toBe(first);
  expect(first).toBeGreaterThanOrEqual(0);
  expect(first).toBeLessThan(1);
  expect(next).not.toBe(first);
});

test('5% 门槛：小于 0.05 命中，等于或大于 0.05 不命中', () => {
  const now = localDay(2026, 11, 25, 12, 0);
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: null, draw: 0 }))
    .toEqual({ publish: true });
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: null, draw: 0.049999 }))
    .toEqual({ publish: true });
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: null, draw: DAILY_REMINDER_HIT_RATE }))
    .toEqual({ publish: false, reason: 'missed' });
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: null, draw: 0.9 }))
    .toEqual({ publish: false, reason: 'missed' });
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: null, draw: Number.NaN }))
    .toEqual({ publish: false, reason: 'missed' });
});

test('当天已入账不抽取：手工新增与导入确认都以本地自然日判断', () => {
  const now = localDay(2026, 11, 25, 21, 0);
  const manual = localDay(2026, 11, 25, 9, 30).toISOString();
  const imported = localDay(2026, 11, 25, 20, 59, 59).toISOString();
  for (const recordedAt of [manual, imported, now.toISOString()]) {
    expect(decideDailyReminder({ now, recordedAt, publishedDay: null, draw: 0 }))
      .toEqual({ publish: false, reason: 'recorded' });
  }
});

test('昨天或跨午夜前的入账不影响今天抽取', () => {
  const now = localDay(2026, 11, 25, 0, 2);
  const lastNight = localDay(2026, 11, 24, 23, 59).toISOString();
  expect(decideDailyReminder({ now, recordedAt: lastNight, publishedDay: null, draw: 0 }))
    .toEqual({ publish: true });
});

test('当天已发卡不再抽取，次日重新按条件判断', () => {
  const now = localDay(2026, 11, 25, 18, 0);
  expect(decideDailyReminder({ now, recordedAt: null, publishedDay: '2026-11-25', draw: 0 }))
    .toEqual({ publish: false, reason: 'published' });
  expect(decideDailyReminder({ now: localDay(2026, 11, 26, 0, 1), recordedAt: null, publishedDay: '2026-11-25', draw: 0 }))
    .toEqual({ publish: true });
});

test('入账时间无法解析时跳过发布，不误发卡片', () => {
  expect(decideDailyReminder({
    now: localDay(2026, 11, 25, 12, 0), recordedAt: 'not-a-timestamp', publishedDay: null, draw: 0,
  })).toEqual({ publish: false, reason: 'unverified' });
});

test('键控抽样在大量区间上接近 5% 命中率', () => {
  let hits = 0;
  let total = 0;
  for (let user = 0; user < 200; user += 1) {
    for (let bucket = 0; bucket < 288; bucket += 1) {
      const draw = dailyReminderDraw(dailyReminderSeed(`owner-${user}`, '2026-11-25', bucket));
      total += 1;
      if (draw < DAILY_REMINDER_HIT_RATE) hits += 1;
    }
  }
  expect(total).toBe(57600);
  expect(hits / total).toBeGreaterThan(0.045);
  expect(hits / total).toBeLessThan(0.055);
});
