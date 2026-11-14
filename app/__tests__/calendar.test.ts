import { asCalendarView, leadingDays, monthDays, monthLength, queryPath, shiftDay, shiftMonth, validDate } from '../src/screens/calendar/calendar';
import { businessToday } from '../src/budgets/budget';

it.each([['1900-02', 28], ['2000-02', 29], ['2024-02', 29], ['2026-04', 30], ['2026-12', 31], ['1000-01', 31], ['9999-12', 31]])(
  '正确排布 %s 的 %i 天', (month, count) => {
    expect(monthLength(month as string)).toBe(count);
    expect(monthDays(month as string)).toHaveLength(count as number);
    expect(new Set(monthDays(month as string)).size).toBe(count);
  },
);
it('周一开头、跨年与极端日期不产生越界后继', () => {
  expect(leadingDays('2026-10')).toBe(3); expect(leadingDays('2026-11')).toBe(6);
  expect(shiftMonth('2026-12', 1)).toBe('2027-01'); expect(shiftMonth('2027-01', -1)).toBe('2026-12');
  expect(shiftMonth('1000-01', -1)).toBeUndefined(); expect(shiftMonth('9999-12', 1)).toBeUndefined();
  expect(shiftDay('9999-12-31', 1)).toBeUndefined(); expect(shiftDay('1000-01-01', -1)).toBeUndefined();
  expect(shiftDay('2099-12-31', 1)).toBe('2100-01-01');
  expect(validDate('2026-02-29')).toBe(false); expect(validDate('2000-02-29')).toBe(true);
  expect(validDate('2026-12-31\n')).toBe(false);
});
it('默认上海业务日和月份不读取设备时区', () => {
  const env = process.env as unknown as Record<string, string | undefined>;
  const before = env.TZ;
  try {
    for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
      env.TZ = zone;
      expect(businessToday(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
      expect(leadingDays('2026-10')).toBe(3);
    }
  } finally { if (before === undefined) { delete env.TZ; } else { env.TZ = before; } }
});

export function fixture(month = '2026-12', from?: string, to?: string, direction?: 'income' | 'expense') {
  return { month, filters: { from: from ?? null, to: to ?? null, direction: direction ?? null },
    totals: { income: '0.00', expense: '0.00', balance: '0.00' }, days: monthDays(month).map(date => {
      const inRange = (!from || date >= from) && (!to || date < to);
      return { date, inRange, income: inRange ? '0.00' : null, expense: inRange ? '0.00' : null, balance: inRange ? '0.00' : null };
    }) };
}
it('只发送契约参数，省略全部方向；保留大额字符串、负结余和范围外 null', () => {
  const query = { month: '2026-12', from: '2026-12-05', to: '2026-12-06' };
  expect(queryPath(query)).toBe('/ledger/calendar?month=2026-12&from=2026-12-05&to=2026-12-06');
  const data = fixture(query.month, query.from, query.to);
  data.totals = { income: '0.00', expense: '9007199254740993.01', balance: '-9007199254740993.01' };
  data.days[4].expense = data.totals.expense; data.days[4].balance = data.totals.balance;
  const view = asCalendarView(data, query);
  expect(view.totals).toEqual(data.totals); expect(view.days[5].expense).toBeNull(); expect(view.days[4].expense).toBe('9007199254740993.01');
});
it.each(['short', 'duplicate', 'float', 'filters', 'null', 'wrong-month', 'newline'])(
  '异常响应 %s 不伪装成空月', (kind) => {
    const value = fixture();
    if (kind === 'short') { value.days.pop(); }
    if (kind === 'duplicate') { value.days[1].date = value.days[0].date; }
    if (kind === 'float') { (value.totals as unknown as { expense: number }).expense = 1.23; }
    if (kind === 'filters') { value.filters.direction = 'expense'; }
    if (kind === 'null') { value.days[0].income = null; }
    if (kind === 'wrong-month') { value.month = '2026-11'; }
    if (kind === 'newline') { value.totals.expense = '0.00\n'; }
    expect(() => asCalendarView(value, { month: '2026-12' })).toThrow();
  },
);
