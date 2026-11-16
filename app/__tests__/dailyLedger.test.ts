import { dailyBounds } from '../src/screens/ledger/dailyLedger';

it.each([
  ['2024-02-29', '2024-03-01'], ['2026-12-31', '2027-01-01'],
  ['1000-01-01', '1000-01-02'], ['9999-12-30', '9999-12-31'],
])('当日 %s 使用半开日期范围', (date, to) => {
  expect(dailyBounds(date)).toEqual({ from: date, to });
});
it('最高业务日省略 to，绝不生成 10000 年', () => {
  expect(dailyBounds('9999-12-31')).toStrictEqual({ from: '9999-12-31' });
});
it.each(['2023-02-29', '1900-02-29', '2026-04-31', '0999-12-31', '10000-01-01', '', '2026-1-1'])('拒绝非法业务日 %s', date => {
  expect(dailyBounds(date)).toBeUndefined();
});
