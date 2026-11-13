import {
  asBudgetView,
  budgetLevel,
  BudgetView,
  businessToday,
  formatYuan,
  parseBudgetInput,
  periodRangeText,
  periodStart,
  remainingPercent,
  usedPercentText,
} from '../src/budgets/budget';

const view = (patch: Partial<BudgetView> & { progress?: BudgetView['progress'] }): BudgetView => ({
  period: 'month',
  start: '2026-11-01',
  end: '2026-12-01',
  budget: { amount: '1500.00', version: 1 },
  ...patch,
});
const progress = (spent: string, remaining: string | null, ratioBps: number | null, overBudget = false) => ({
  spent,
  remaining,
  ratioBps,
  overBudget,
});

test('业务日固定按 Asia/Shanghai 计算，不受设备时区影响', () => {
  expect(businessToday(new Date('2026-11-30T15:59:59.999Z'))).toBe('2026-11-30');
  expect(businessToday(new Date('2026-11-30T16:00:00.000Z'))).toBe('2026-12-01');
  expect(businessToday(new Date('2026-12-31T16:00:00.000Z'))).toBe('2027-01-01');
});

test('周从周一开始、月从 1 日开始，跨月跨年按实际日历', () => {
  expect(periodStart('month', '2026-11-13')).toBe('2026-11-01');
  expect(periodStart('week', '2026-11-13')).toBe('2026-11-09'); // 周五
  expect(periodStart('week', '2026-11-09')).toBe('2026-11-09'); // 周一
  expect(periodStart('week', '2026-11-15')).toBe('2026-11-09'); // 周日
  expect(periodStart('week', '2026-12-03')).toBe('2026-11-30'); // 跨月
  expect(periodStart('week', '2027-01-02')).toBe('2026-12-28'); // 跨年
});

test('周期显示用服务端起止日期，结束日不含在内', () => {
  expect(periodRangeText('2026-11-01', '2026-12-01')).toBe('11月1日—11月30日');
  expect(periodRangeText('2026-12-28', '2027-01-04')).toBe('12月28日—1月3日');
});

test.each([
  ['1500', '1500'],
  ['0', '0'],
  ['0.5', '0.5'],
  ['1500.50', '1500.50'],
  [' 200 ', '200'],
  ['01500', '1500'],
  ['9999999999.99', '9999999999.99'],
])('合法预算输入 %p 规范为 %p', (input, amount) => {
  expect(parseBudgetInput(input)).toEqual({ ok: true, amount });
});

test.each([
  ['', '请输入预算金额'],
  ['   ', '请输入预算金额'],
  ['-1', '预算不能为负数'],
  ['12.345', '金额最多保留两位小数'],
  ['abc', '请输入数字金额，例如 1500 或 1500.50'],
  ['1e3', '请输入数字金额，例如 1500 或 1500.50'],
  ['1,500', '请输入数字金额，例如 1500 或 1500.50'],
  ['12.', '请输入数字金额，例如 1500 或 1500.50'],
  ['10000000000', '预算不能超过 9,999,999,999.99 元'],
])('非法预算输入 %p 提示 %p', (input, error) => {
  expect(parseBudgetInput(input)).toEqual({ ok: false, error });
});

test('金额展示保留两位小数、千分位，负数为超支', () => {
  expect(formatYuan('1079.50')).toBe('¥1,079.50');
  expect(formatYuan('200')).toBe('¥200.00');
  expect(formatYuan('0.5')).toBe('¥0.50');
  expect(formatYuan('-12.00')).toBe('-¥12.00');
  expect(formatYuan('9999999999.99')).toBe('¥9,999,999,999.99');
  expect(formatYuan('-0.00')).toBe('¥0.00');
});

test('Spec 07 各状态映射为 PRD 状态，零预算与未设置区分', () => {
  expect(budgetLevel(view({ budget: null, progress: progress('42.00', null, null) }))).toBe('unset');
  expect(budgetLevel(view({ progress: progress('0.00', '1500.00', 0) }))).toBe('ok');
  expect(budgetLevel(view({ progress: progress('1274.99', '225.01', 8499) }))).toBe('ok');
  expect(budgetLevel(view({ progress: progress('1275.00', '225.00', 8500) }))).toBe('tight');
  expect(budgetLevel(view({ progress: progress('1500.00', '0.00', 10000) }))).toBe('full');
  expect(budgetLevel(view({ progress: progress('1600.00', '-100.00', 10666, true) }))).toBe('over');
  const zero = { amount: '0.00', version: 1 };
  expect(budgetLevel(view({ budget: zero, progress: progress('0.00', '0.00', null) }))).toBe('full');
  expect(budgetLevel(view({ budget: zero, progress: progress('5.00', '-5.00', null, true) }))).toBe('over');
});

test('百分比取服务端万分比并向下取整，未设置或零预算不显示', () => {
  expect(usedPercentText(2803)).toBe('28.0%');
  expect(usedPercentText(2809)).toBe('28.0%');
  expect(usedPercentText(8955)).toBe('89.5%');
  expect(usedPercentText(1000000)).toBe('10000.0%');
  expect(usedPercentText(null)).toBeNull();
  expect(remainingPercent(2803)).toBeCloseTo(71.97);
  expect(remainingPercent(12000)).toBe(0);
  expect(remainingPercent(null)).toBe(0);
});

test('响应形状不符或周期不一致时视为读取失败', () => {
  const ok = {
    period: 'week',
    start: '2026-11-09',
    end: '2026-11-16',
    budget: null,
    progress: progress('0.00', null, null),
  };
  expect(asBudgetView(ok, 'week', '2026-11-09')).toEqual(ok);
  expect(asBudgetView({ ...ok, progress: undefined }, 'week', '2026-11-09')).toBeTruthy();
  expect(asBudgetView({}, 'week', '2026-11-09')).toBeNull();
  expect(asBudgetView(null, 'week', '2026-11-09')).toBeNull();
  expect(asBudgetView(ok, 'month', '2026-11-09')).toBeNull();
  expect(asBudgetView(ok, 'week', '2026-11-02')).toBeNull();
  expect(asBudgetView({ ...ok, budget: { amount: 1500, version: 1 } }, 'week', '2026-11-09')).toBeNull();
  expect(asBudgetView({ ...ok, progress: { ...ok.progress, spent: 0 } }, 'week', '2026-11-09')).toBeNull();
  expect(asBudgetView({ ...ok, progress: null }, 'week', '2026-11-09')).toBeNull();
});
