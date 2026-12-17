import {
  axisTicks, chartMetrics, cumulativeCents, dailyCents, dayLabelIndices, isEmptyPeriod, labelMode,
  lastDayIndex, lastMonthIndex, niceTicks, paceCents, paceDiffCents, parseBalanceCents, parseCents,
  topLabelIndices,
} from '../src/screens/ledger/trendSeries';

const point = (bucket: string, income: string, expense: string) => ({
  bucket, income, expense, balance: '0.00',
});

describe('趋势金额解析', () => {
  it('结余允许负数，按整数分保留精度并归一化零值', () => {
    expect(parseBalanceCents('-12.50')).toBe(-1250);
    expect(parseBalanceCents('-0.01')).toBe(-1);
    expect(parseBalanceCents('-9999999999999.99')).toBe(-999999999999999);
    expect(parseBalanceCents('-0.00')).toBe(0);
    expect(parseBalanceCents('0.00')).toBe(0);
    expect(parseBalanceCents('12.5')).toBe(1250);
    for (const value of [null, undefined, 12, '-', '--1', '+1', '-1.234', '-01.00', '-10000000000000.00', '']) {
      expect(parseBalanceCents(value)).toBeNull();
    }
  });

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

describe('每日序列', () => {
  it('按方向取每日金额，不做累计', () => {
    const points = [point('2026-11-01', '10.00', '5.00'), point('2026-11-02', '0.00', '2.50')];
    expect(dailyCents(points, 'expense', 1)).toEqual([500, 250]);
    expect(dailyCents(points, 'income', 1)).toEqual([1000, 0]);
    expect(dailyCents(points, 'expense', 0)).toEqual([500]);
  });

  it('任一节点不合契约时整组不可用', () => {
    const points = [point('2026-11-01', '0.00', '5.00'), point('2026-11-02', '0.00', 'bad')];
    expect(dailyCents(points, 'expense', 1)).toBeNull();
  });

  it('没有可画节点时返回空数组', () => {
    expect(dailyCents([], 'expense', -1)).toEqual([]);
  });
});

describe('坐标轴刻度', () => {
  it('X 轴固定五档且不随天数变化而变密', () => {
    expect(axisTicks(31)).toEqual([1, 9, 16, 24, 31]);
    expect(axisTicks(30)).toEqual([1, 8, 16, 23, 30]);
    expect(axisTicks(28)).toEqual([1, 8, 15, 21, 28]);
  });

  it('极短月份不重复点位', () => {
    expect(axisTicks(2)).toEqual([1, 2]);
    expect(axisTicks(1)).toEqual([1]);
  });

  it('金额轴取 1/2/5 档并向上覆盖最大值', () => {
    expect(niceTicks(80)).toEqual([0, 20, 40, 60, 80]);
    expect(niceTicks(61.56)).toEqual([0, 20, 40, 60, 80]);
    expect(niceTicks(482.76)).toEqual([0, 200, 400, 600]);
    expect(niceTicks(0)).toEqual([0, 1]);
  });
});

describe('柱顶标注策略', () => {
  it('柱子稀疏时全标', () => {
    expect(labelMode(3, 266)).toBe('all');
    expect(labelMode(12, 266)).toBe('all');
  });

  it('柱子密集时只标最高的几根', () => {
    expect(labelMode(20, 266)).toBe('top');
    expect(labelMode(30, 266)).toBe('top');
  });

  it('没有柱子时不触发降级', () => {
    expect(labelMode(0, 266)).toBe('all');
  });

  it('取数值最大的下标，忽略零与空值', () => {
    expect(topLabelIndices([0, 500, null, 300, 900], 3)).toEqual([4, 1, 3]);
    expect(topLabelIndices([0, 0], 3)).toEqual([]);
  });
});

describe('柱子日期标注', () => {  it('间隔足够时全部保留', () => {
    // 30 天、266 宽，相邻一天约 9.2px；1/11/13 号间隔分别为 92px、18px。
    expect(dayLabelIndices([0, 10, 12], 30, 266)).toEqual([0, 10, 12]);
  });

  it('相邻两天都记账时只留前一个，避免文字重叠', () => {
    expect(dayLabelIndices([4, 5], 30, 266)).toEqual([4]);
  });

  it('间距刚好达到阈值时保留', () => {
    // 31 天、300 宽时一天 10px，间隔 2 天正好 20px ≥ 18。
    expect(dayLabelIndices([0, 2], 31, 300)).toEqual([0, 2]);
  });

  it('没有柱子时返回空数组', () => {
    expect(dayLabelIndices([], 30, 266)).toEqual([]);
  });
});

describe('年视图截止月', () => {
  it('当年画到当前月', () => {
    expect(lastMonthIndex('2026', 12, '2026-11-14')).toBe(10);
  });

  it('历史年画满 12 个月', () => {
    expect(lastMonthIndex('2025', 12, '2026-11-14')).toBe(11);
  });

  it('未来年不画', () => {
    expect(lastMonthIndex('2027', 12, '2026-11-14')).toBe(-1);
  });

  it('空节点返回 -1', () => {
    expect(lastMonthIndex('2026', 0, '2026-11-14')).toBe(-1);
  });
});

describe('图表随字号缩放', () => {
  it('标准字号保持原始几何', () => {
    expect(chartMetrics(1)).toEqual({
      scale: 1, labelSize: 9, width: 300, height: 150, left: 26, bottom: 29,
    });
  });

  it('字号放大时文字与边距同步增大', () => {
    const metrics = chartMetrics(1.2);
    expect(metrics.scale).toBe(1.2);
    expect(metrics.labelSize).toBeCloseTo(10.8);
    expect(metrics.height).toBeGreaterThan(150);
    expect(metrics.left).toBeGreaterThan(26);
  });

  it('上限 1.4，避免继续放大导致节点挤不下', () => {
    expect(chartMetrics(2).scale).toBe(1.4);
  });

  it('小于 1 的字号按 1 处理，不缩到看不清', () => {
    expect(chartMetrics(0.8).scale).toBe(1);
  });
});
