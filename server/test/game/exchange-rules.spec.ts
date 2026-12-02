import { businessDateAt } from '../../src/ledger/business-date.js';
import { COINS_PER_POINT, WEEKLY_EXCHANGE_LIMIT, exchangeWeekStart } from '../../src/game/game-rules.js';

describe('校园兑换周规则', () => {
  it('每分扣 100 青禾币，每个上海自然周限 300 分', () => {
    expect(COINS_PER_POINT * 2).toBe(200);
    expect(WEEKLY_EXCHANGE_LIMIT).toBe(300);
  });

  it.each([
    ['2026-11-29T15:59:59.999Z', '2026-11-23'],
    ['2026-11-29T16:00:00.000Z', '2026-11-30'],
    ['2026-12-31T16:00:00.000Z', '2026-12-28'],
  ])('由数据库时刻 %s 所属上海业务日计算周一 %s', (instant, monday) => {
    expect(exchangeWeekStart(businessDateAt(new Date(instant))).toISOString().slice(0, 10)).toBe(monday);
  });
});
