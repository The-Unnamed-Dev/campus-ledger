import { currentBudgetCycles } from '../../src/budgets/budget-input.js';

describe('当前预算周期以北京时间为准', () => {
  test.each([
    ['周日最后一毫秒', '2026-11-29T15:59:59.999Z', '2026-11-23', '2026-11-30', '2026-11-01', '2026-12-01'],
    ['进入周一', '2026-11-29T16:00:00.000Z', '2026-11-30', '2026-12-07', '2026-11-01', '2026-12-01'],
    ['进入新年', '2026-12-31T16:00:00.000Z', '2026-12-28', '2027-01-04', '2027-01-01', '2027-02-01'],
    ['闰年二月最后一天', '2028-02-28T16:00:00.000Z', '2028-02-28', '2028-03-06', '2028-02-01', '2028-03-01'],
  ])('%s', (_label, instant, weekStart, weekEnd, monthStart, monthEnd) => {
    expect(currentBudgetCycles(new Date(instant))).toEqual([
      { period: 'week', start: weekStart, end: weekEnd },
      { period: 'month', start: monthStart, end: monthEnd },
    ]);
  });
});
