import {
  addDays, calendarCells, compactYuan, dateTitle, dayTotals, groupByDate, localDate,
  monthEndExclusive, monthStart, rangeOf, shiftMonth, validateAmount, weekStart,
} from '../src/screens/ledger/ledgerFormat';

describe('账单日期与金额', () => {
  it('业务日固定按 Asia/Shanghai 计算', () => {
    expect(localDate(new Date('2026-11-12T16:30:00.000Z'))).toBe('2026-11-13');
    expect(localDate(new Date('2026-11-12T15:59:59.000Z'))).toBe('2026-11-12');
  });

  it('月、周与日期加减使用不含上界的业务日', () => {
    expect(monthStart('2026-11-13')).toBe('2026-11-01');
    expect(monthEndExclusive('2026-11-13')).toBe('2026-12-01');
    expect(monthEndExclusive('2026-12-31')).toBe('2027-01-01');
    expect(weekStart('2026-11-13')).toBe('2026-11-09');
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
  });

  it('自定义筛选转换为不含上界的区间', () => {
    expect(rangeOf('custom', { from: '2026-11-01', to: '2026-11-03' }))
      .toEqual({ from: '2026-11-01', toExclusive: '2026-11-04' });
  });

  it('近 7 天是滚动 7 天而不是自然周', () => {
    const today = localDate();
    expect(rangeOf('week')).toEqual({ from: addDays(today, -6), toExclusive: addDays(today, 1) });
  });

  it('自定义单边或倒置时不会发出非法区间', () => {
    expect(rangeOf('custom', { to: '2026-11-01' }))
      .toEqual({ from: '2026-11-01', toExclusive: '2026-11-02' });
    expect(rangeOf('custom', { from: '2026-11-10', to: '2026-11-01' }))
      .toEqual({ from: '2026-11-01', toExclusive: '2026-11-11' });
  });

  it('金额输入拒绝空、零、负数、超过两位小数与上限', () => {
    expect(validateAmount('18.5')).toEqual({ amount: '18.50' });
    expect(validateAmount('100')).toEqual({ amount: '100.00' });
    expect(validateAmount('')).toEqual({ error: '请输入金额' });
    expect(validateAmount('0')).toEqual({ error: '金额必须大于 0' });
    expect(validateAmount('-1')).toEqual({ error: '金额必须大于 0' });
    expect(validateAmount('1.234')).toEqual({ error: '金额最多两位小数' });
    expect(validateAmount('10000000000')).toEqual({ error: '金额超出上限' });
  });

  it('日期标题包含中文年月日、星期与今天标记', () => {
    expect(dateTitle('2026-11-13', '2026-11-13')).toBe('2026年11月13日 周五 · 今天');
    expect(dateTitle('2026-11-12', '2026-11-13')).toBe('2026年11月12日 周四');
  });

  it('月历从周一开始并包含完整日期', () => {
    const cells = calendarCells('2026-11');
    expect(cells.filter(Boolean)).toHaveLength(30);
    expect(cells.find(Boolean)).toBe('2026-11-01');
    expect(cells.length % 7).toBe(0);
  });

  it('按日期分组并精确合计当日收支', () => {
    const items = [
      { occurredOn: '2026-11-13', direction: 'expense' as const, amount: '18.00' },
      { occurredOn: '2026-11-13', direction: 'income' as const, amount: '20.00' },
      { occurredOn: '2026-11-12', direction: 'expense' as const, amount: '7.70' },
    ];
    const groups = groupByDate(items);
    expect(groups.map(group => group.date)).toEqual(['2026-11-13', '2026-11-12']);
    expect(dayTotals(groups[0].items)).toEqual({ expense: '18.00', income: '20.00' });
    expect(dayTotals(groups[1].items)).toEqual({ expense: '7.70', income: '0.00' });
  });

  it('日历紧凑金额去掉无意义尾零，不四舍五入', () => {
    expect(compactYuan('12.50')).toBe('12.5');
    expect(compactYuan('8.80')).toBe('8.8');
    expect(compactYuan('170.00')).toBe('170');
    expect(compactYuan('0.05')).toBe('0.05');
  });

  it('日历紧凑金额过长时只留整数，避免撑破格子', () => {
    expect(compactYuan('1234.56')).toBe('1235');
    expect(compactYuan('1234.56', 8)).toBe('1234.56');
  });

  it('日历紧凑金额遇到非法输入返回空串', () => {
    expect(compactYuan('abc')).toBe('');
  });
});
