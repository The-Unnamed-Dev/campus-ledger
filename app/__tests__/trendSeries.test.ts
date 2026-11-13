import {
  cumulativeCents, isEmptyPeriod, lastDayIndex, paceCents, paceDiffCents, parseCents,
} from '../src/screens/ledger/trendSeries';

const point = (bucket: string, income: string, expense: string) => ({
  bucket, income, expense, balance: '0.00',
});

describe('趋势金额解析', () => {
  it('按整数分解析规范金额', () => {
    expect(parseCents('0.00')).toBe(0);
    expect(parseCents('18.00')).toBe(1800);
    expect(parseCents('0.05')).toBe(5);
    expect(parseCents('1.5')).toBe(150);
    expect(parseCents('9999999999.99')).toBe(999999999999);
  });

  it('拒绝不符合契约的金额，不静默当零', () => {
    ['', '1,000.00', '1.234', '-1.00', '01.00', '1.', 'abc'].forEach(value => {
      expect(parseCents(value)).toBeNull();
    });
  });
});

describe('趋势累计', () => {
  it('按方向累计到指定节点', () => {
    const points = [point('2026-11-01', '10.00', '5.00'), point('2026-11-02', '0.00', '2.50')];
    expect(cumulativeCents(points, 'expense', 1)).toEqual([500, 750]);
    expect(cumulativeCents(points, 'income', 1)).toEqual([1000, 1000]);
    expect(cumulativeCents(points, 'expense', 0)).toEqual([500]);
  });

  it('任一节点金额不合契约时整条曲线不可用', () => {
    const points = [point('2026-11-01', '0.00', '5.00'), point('2026-11-02', '0.00', 'oops')];
    expect(cumulativeCents(points, 'expense', 1)).toBeNull();
  });

  it('没有可画节点时返回空序列', () => {
    expect(cumulativeCents([], 'expense', -1)).toEqual([]);
  });
});

describe('按所选月份决定截至日', () => {
  it('当月画到今天', () => {
    expect(lastDayIndex('2026-11', 30, '2026-11-13')).toBe(12);
  });

  it('历史月画到月末', () => {
    expect(lastDayIndex('2026-10', 31, '2026-11-13')).toBe(30);
    expect(lastDayIndex('2026-02', 28, '2026-11-13')).toBe(27);
  });

  it('月末当天不超过节点数', () => {
    expect(lastDayIndex('2026-11', 30, '2026-11-30')).toBe(29);
  });

  it('未来月没有节点可画', () => {
    expect(lastDayIndex('2026-12', 31, '2026-11-13')).toBe(-1);
  });
});

describe('预算节奏', () => {
  it('按整月天数均分', () => {
    expect(paceCents(300000, 10, 30)).toBe(100000);
    expect(paceCents(300000, 1, 31)).toBe(9677);
    expect(paceCents(300000, 31, 31)).toBe(300000);
  });

  it('无预算、零预算或没有已过天数时不给结论', () => {
    expect(paceDiffCents(5000, null, 10, 30)).toBeNull();
    expect(paceDiffCents(5000, 0, 10, 30)).toBeNull();
    expect(paceDiffCents(0, 300000, 0, 30)).toBeNull();
  });

  it('历史月按整月预算比较', () => {
    expect(paceDiffCents(320000, 300000, 31, 31)).toBe(20000);
    expect(paceDiffCents(280000, 300000, 31, 31)).toBe(-20000);
  });
});

describe('空周期判定', () => {
  it('收支都为 0 才算空', () => {
    expect(isEmptyPeriod({ income: '0.00', expense: '0.00' })).toBe(true);
    expect(isEmptyPeriod({ income: '0.01', expense: '0.00' })).toBe(false);
  });

  it('金额不合契约时不判为空，交给错误提示', () => {
    expect(isEmptyPeriod({ income: 'x', expense: '0.00' })).toBe(false);
  });
});
