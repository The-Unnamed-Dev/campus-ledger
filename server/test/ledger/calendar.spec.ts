import { parseCalendarQuery, presentCalendar } from '../../src/ledger/ledger-calendar.js';

describe('月历参数与业务日', () => {
  it('省略月份按上海业务时区取月，月份与方向独立于进程时区', () => {
    const before = process.env.TZ;
    try {
      for (const zone of ['UTC', 'Asia/Shanghai', 'America/Los_Angeles']) {
        process.env.TZ = zone;
        expect(parseCalendarQuery('/ledger/calendar', new Date('2026-12-31T16:00:00Z')).month).toBe('2027-01');
        expect(parseCalendarQuery('/ledger/calendar?direction=expense', new Date('2024-02-29T15:59:59Z')).month).toBe('2024-02');
      }
    } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  });
  it.each([['1000-01', 31], ['1900-02', 28], ['2000-02', 29], ['2024-02', 29], ['2026-04', 30], ['2026-12', 31], ['9999-12', 31]])(
    '月份 %s 的长度为 %i，日期有序且无越界后继', (month, length) => {
      const query = parseCalendarQuery(`/?month=${month}`);
      const view = presentCalendar(query, []);
      expect(view.days).toHaveLength(length as number);
      expect(view.days[0]!.date).toBe(`${month}-01`);
      expect(view.days.at(-1)!.date).toBe(`${month}-${length}`);
      expect(JSON.stringify(view)).not.toContain('10000');
      if (month === '9999-12') expect(query.bounds).toEqual({ start: '9999-12-01', endInclusive: '9999-12-31' });
    });
  it.each(['?month=', '?month=2026-1', '?month=0999-12', '?month=10000-01', '?month=2026-00', '?month=2026-13',
    '?from=2026-02-29', '?to=2026-04-31', '?from=2026-12-01&to=2026-12-01', '?from=2026-12-02&to=2026-12-01',
    '?direction=all', '?direction=', '?direction=Income', '?month=2026-12&month=2026-12', '?month=2026-12&%6donth=2026-11',
    '?from=', '?from=2026-12-01&from=2026-12-01', '?to=2026-12-02&to=2026-12-03',
    '?direction=income&direction=expense', '?month=%202026-12', '?ownerId=other', '?__proto__=x', '?month[]=2026-12'])(
    '拒绝无效或歧义参数 %s', (query) => expect(() => parseCalendarQuery('/' + query)).toThrow());
});

describe('月历响应与精确金额', () => {
  it('只对显示月内筛选范围补零，筛选外用 null 区分，日合计与概览一致', () => {
    const query = parseCalendarQuery('/?month=2026-12&from=2026-12-05&to=2026-12-10');
    const view = presentCalendar(query, [{ date: '2026-12-05', incomeMinor: '10000', expenseMinor: '2030' }]);
    expect(view.filters).toEqual({ from: '2026-12-05', to: '2026-12-10', direction: null });
    expect(view.days[3]).toEqual({ date: '2026-12-04', inRange: false, income: null, expense: null, balance: null });
    expect(view.days[4]).toEqual({ date: '2026-12-05', inRange: true, income: '100.00', expense: '20.30', balance: '79.70' });
    expect(view.days[5]).toEqual({ date: '2026-12-06', inRange: true, income: '0.00', expense: '0.00', balance: '0.00' });
    expect(view.days[9]!.inRange).toBe(false);
    expect(view.totals).toEqual({ income: '100.00', expense: '20.30', balance: '79.70' });
  });
  it('跨月筛选取显示月交集，合法无交集返回全部范围外与零合计', () => {
    const partial = presentCalendar(parseCalendarQuery('/?month=2026-12&from=2026-11-20&to=2026-12-03'), []);
    expect(partial.days.filter((day) => day.inRange).map((day) => day.date)).toEqual(['2026-12-01', '2026-12-02']);
    const disjoint = presentCalendar(parseCalendarQuery('/?month=2026-12&from=2027-01-01'), []);
    expect(disjoint.days.every((day) => !day.inRange && day.expense === null)).toBe(true);
    expect(disjoint.totals).toEqual({ income: '0.00', expense: '0.00', balance: '0.00' });
  });
  it('超过 JS 安全整数及单笔金额上限的聚合保留最后一分和负结余', () => {
    const view = presentCalendar(parseCalendarQuery('/?month=2026-12'), [
      { date: '2026-12-01', incomeMinor: '1', expenseMinor: '900719925474099301' },
      { date: '2026-12-31', incomeMinor: '2', expenseMinor: '99' },
    ]);
    expect(view.days[0]!.expense).toBe('9007199254740993.01');
    expect(view.totals).toEqual({ income: '0.03', expense: '9007199254740994.00', balance: '-9007199254740993.97' });
  });
  it.each([
    [{ date: '2026-11-30', incomeMinor: '0', expenseMinor: '1' }],
    [{ date: '2026-12-04', incomeMinor: '0', expenseMinor: '1' }],
    [{ date: '2026-12-05', incomeMinor: '1.1', expenseMinor: '0' }],
    [{ date: '2026-12-05', incomeMinor: '0', expenseMinor: '-1' }],
    [{ date: '2026-12-05', incomeMinor: '0', expenseMinor: '1' }, { date: '2026-12-05', incomeMinor: '0', expenseMinor: '2' }],
  ])('异常 SQL 结果不被包装成成功数据 %#', (...rows) => {
    expect(() => presentCalendar(parseCalendarQuery('/?month=2026-12&from=2026-12-05'), rows)).toThrow();
  });
  it('拒绝筛选方向外的非零聚合', () => {
    expect(() => presentCalendar(parseCalendarQuery('/?month=2026-12&direction=income'), [
      { date: '2026-12-01', incomeMinor: '1', expenseMinor: '1' },
    ])).toThrow();
  });
});
