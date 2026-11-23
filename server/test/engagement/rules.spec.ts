import { businessDay, checkInInput, currentStreak, nextReset, streakMilestones } from '../../src/engagement/rules.js';
import { loadConfig } from '../../src/config/env.js';

describe('签到业务日和真实记账激励', () => {
  it.each(['', 'enabled', 'TRUE', '1', 'false '])('启动拒绝非法积分开关 %s', value => {
    expect(() => loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:3306/fixture', ENGAGEMENT_ENABLED: value })).toThrow(/ENGAGEMENT_ENABLED/);
  });
  it.each([
    ['2026-12-31T15:59:59.999Z', '2026-12-31'], ['2026-12-31T16:00:00.000Z', '2027-01-01'],
    ['2028-02-28T16:00:00.000Z', '2028-02-29'], ['2028-02-29T16:00:00.000Z', '2028-03-01'],
  ])('UTC %s 按北京时间归属 %s', (instant, day) => expect(businessDay(new Date(instant))).toBe(day));
  it('跨年重置边界精确且不读设备时区', () => expect(nextReset('2026-12-31')).toBe('2026-12-31T16:00:00.000Z'));
  it.each([null, [], {}, { businessDay: '2026-02-29', rulesVersion: 'points-v1' },
    { businessDay: '2026-11-23T00:00:00Z', rulesVersion: 'points-v1' },
    { businessDay: '2026-11-23', rulesVersion: 'points-v1', userId: 'victim' },
    { businessDay: 20261123, rulesVersion: 'points-v1' },
  ])('拒绝非法日期及伪造归属 %j', value => expect(() => checkInInput(value)).toThrow());
  it('不依赖请求字段插入顺序', () => expect(checkInInput({ rulesVersion: 'points-v1', businessDay: '2028-02-29' })).toEqual({ businessDay: '2028-02-29', rulesVersion: 'points-v1' }));
  const days = Array.from({ length: 15 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
  it('乱序重复事件只在真实连续段第 7、14 天奖励', () => {
    expect(streakMilestones([...days].reverse().concat(days))).toEqual(['2026-11-07', '2026-11-14']);
    expect(streakMilestones(days.filter(day => day !== '2026-11-07'))).toEqual(['2026-11-14']);
  });
  it('今天尚未记账延续昨天，隔日中断；签到不构成活动事实', () => {
    expect(currentStreak(days, '2026-11-15')).toBe(15);
    expect(currentStreak(days, '2026-11-16')).toBe(15);
    expect(currentStreak(days, '2026-11-17')).toBe(0);
    expect(currentStreak([], '2026-11-15')).toBe(0);
  });
});
