import type { BudgetView } from '../src/budgets/budget';
import { budgetAdvice, todayAdvice, todaySummary } from '../src/game/campusAdvice';

const leapMonth: BudgetView = {
  period: 'month', start: '2028-02-01', end: '2028-03-01',
  budget: { amount: '100.00', version: 1 },
  progress: { spent: '25.50', remaining: '74.50', ratioBps: 2550, overBudget: false },
};

test('预算建议的剩余额度包含计划占用，闰月日均与账单页同一舍入', () => {
  expect(budgetAdvice({
    ...leapMonth,
    progress: {
      ...leapMonth.progress!,
      allocation: { planned: '9.38', remaining: '65.12', ratioBps: 3488, overBudget: false },
    },
  })).toBe('月预算剩余 ¥65.12 · 日均 ¥3.45');
  expect(budgetAdvice(leapMonth)).toBe('月预算剩余 ¥74.50 · 日均 ¥3.45');
});

test('区分未设置、零预算、超支和不可用的月预算', () => {
  expect(budgetAdvice({ ...leapMonth, budget: null })).toContain('还没设月预算');
  expect(budgetAdvice({ ...leapMonth, progress: undefined })).toBeUndefined();
  expect(budgetAdvice()).toBeUndefined();
  expect(budgetAdvice({ ...leapMonth, period: 'week' })).toBeUndefined();
  const zero = { ...leapMonth, budget: { amount: '0.00', version: 1 } };
  expect(budgetAdvice({
    ...zero, progress: { spent: '0.00', remaining: '0.00', ratioBps: null, overBudget: false },
  })).toBe('月预算剩余 ¥0.00');
  expect(budgetAdvice({
    ...zero, progress: { spent: '0.01', remaining: '-0.01', ratioBps: null, overBudget: true },
  })).toBe('月预算超出 ¥0.01');
});

test('今日概览按全量汇总显示大额金额，区分零记录与无法读取', () => {
  const page = {
    items: [], nextCursor: 'next', totalCount: 124,
    totals: { expense: '90071992547409.93', income: '0.00', balance: '-90071992547409.93' },
  };
  expect(todayAdvice(todaySummary(page))).toBe('今天记了 124 笔，支出 ¥90,071,992,547,409.93');
  expect(todayAdvice(todaySummary({ ...page, totalCount: -1 }))).toBeUndefined();
  expect(todayAdvice(todaySummary({ ...page, totals: { ...page.totals, expense: 'NaN' } }))).toBeUndefined();
  expect(todayAdvice({ count: 0, expense: '0.00' })).toBe('今天还没有记账，记一笔吧。');
  expect(todayAdvice({ count: 1, expense: '0.00' })).toBe('今天记了 1 笔，支出 ¥0.00');
});
