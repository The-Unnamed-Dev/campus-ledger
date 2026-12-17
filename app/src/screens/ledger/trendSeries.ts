// 账单页趋势的纯逻辑：金额按整数分累计、按所选月份决定画到哪一天、预算节奏与差值。
// 口径见 PRD §8：趋势固定按月，不随首页周/月切换；月预算未设置时不画节奏线。
// 金额一律按两位小数的规范元文本解析为整数分，不用浮点元累计。

import type { Direction } from './ledgerFormat';

export interface TrendPoint {
  bucket: string;
  income: string;
  expense: string;
  balance: string;
}

const AMOUNT = /^(?:0|[1-9][0-9]{0,12})(?:\.([0-9]{1,2}))?$/;

/** 解析规范金额为整数分；格式不符合契约时返回 null，由调用方决定如何提示，不静默当零。 */
export function parseCents(amount: string): number | null {
  if (!AMOUNT.test(amount)) {
    return null;
  }
  const [integer, fraction = ''] = amount.split('.');
  return Number(integer) * 100 + Number(fraction.padEnd(2, '0'));
}

/** 只有结余允许为负，收支仍按非负金额校验。 */
export function parseBalanceCents(amount: unknown): number | null {
  if (typeof amount !== 'string') return null;
  if (!amount.startsWith('-')) return parseCents(amount);
  const cents = parseCents(amount.slice(1));
  return cents === null || cents === 0 ? cents : -cents;
}

/**
 * 该月趋势可画到的最后一天下标（0 起）。
 * 当月画到今天，历史月画到月末；未来月没有账目，返回 -1。
 */
export function lastDayIndex(month: string, dayCount: number, today: string): number {
  if (dayCount <= 0) {
    return -1;
  }
  const currentMonth = today.slice(0, 7);
  if (month === currentMonth) {
    return Math.min(dayCount - 1, Number(today.slice(8, 10)) - 1);
  }
  return month < currentMonth ? dayCount - 1 : -1;
}

/**
 * 该年趋势可画到的最后一个月下标（0 起）。节点是月份。
 * 当年画到当前月，历史年画到 12 月；未来年返回 -1。
 */
export function lastMonthIndex(year: string, monthCount: number, today: string): number {
  if (monthCount <= 0) {
    return -1;
  }
  const currentYear = today.slice(0, 4);
  if (year === currentYear) {
    return Math.min(monthCount - 1, Number(today.slice(5, 7)) - 1);
  }
  return year < currentYear ? monthCount - 1 : -1;
}

/**
 * 按方向累计到 lastIndex（含）。任一节点金额不符合契约时返回 null，
 * 避免把解析失败画成一条零曲线。
 */
export function cumulativeCents(
  points: TrendPoint[],
  direction: Direction,
  lastIndex: number,
): number[] | null {
  if (lastIndex < 0) {
    return [];
  }
  let sum = 0;
  const series: number[] = [];
  const limit = Math.min(lastIndex, points.length - 1);
  for (let index = 0; index <= limit; index += 1) {
    const point = points[index];
    const cents = parseCents(direction === 'expense' ? point.expense : point.income);
    if (cents === null) {
      return null;
    }
    sum += cents;
    series.push(sum);
  }
  return series;
}

/** 预算按整月天数均分，第 elapsedDays 天结束时应累计到的分值。 */
export function paceCents(budgetCents: number, elapsedDays: number, dayCount: number): number {
  if (dayCount <= 0) {
    return 0;
  }
  return Math.round((budgetCents * Math.min(Math.max(elapsedDays, 0), dayCount)) / dayCount);
}

/** 实际累计与预算节奏的差值；无预算、已花为 0 或方向为收入时不给出结论。 */
export function paceDiffCents(
  runCents: number,
  budgetCents: number | null,
  elapsedDays: number,
  dayCount: number,
): number | null {
  if (budgetCents === null || budgetCents <= 0 || elapsedDays <= 0) {
    return null;
  }
  return runCents - paceCents(budgetCents, elapsedDays, dayCount);
}

/** 整月收入与支出都为 0 时视为空周期；任一金额不合契约返回 false，交给错误提示处理。 */
export function isEmptyPeriod(totals: { income: string; expense: string }): boolean {
  const income = parseCents(totals.income);
  const expense = parseCents(totals.expense);
  return income === 0 && expense === 0;
}

/** 每日金额（分），与累计同源；任一节点不合契约返回 null。 */
export function dailyCents(
  points: TrendPoint[],
  direction: Direction,
  lastIndex: number,
): (number | null)[] | null {
  if (lastIndex < 0) {
    return [];
  }
  const series: number[] = [];
  const limit = Math.min(lastIndex, points.length - 1);
  for (let index = 0; index <= limit; index += 1) {
    const point = points[index];
    const cents = parseCents(direction === 'expense' ? point.expense : point.income);
    if (cents === null) {
      return null;
    }
    series.push(cents);
  }
  return series;
}

/**
 * X 轴固定五档日期（1 起到月末均分），不随记录密度变化，
 * 因此数据再密也不会挤在一起。
 */
export function axisTicks(dayCount: number): number[] {
  if (dayCount <= 1) {
    return [1];
  }
  const count = 5;
  const ticks = new Set<number>();
  for (let index = 0; index < count; index += 1) {
    ticks.add(Math.round(1 + ((dayCount - 1) * index) / (count - 1)));
  }
  return [...ticks].sort((a, b) => a - b);
}

/** 金额轴刻度（元）：取 1/2/5 系列步长，向上覆盖最大值。 */
export function niceTicks(maxYuan: number, count = 4): number[] {
  if (!Number.isFinite(maxYuan) || maxYuan <= 0) {
    return [0, 1];
  }
  const rawStep = maxYuan / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  const top = Math.ceil(maxYuan / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= top + step * 0.001; value += step) {
    ticks.push(Number(value.toFixed(2)));
  }
  return ticks;
}

/**
 * 柱顶数值是否全标。按有值柱数与绘图宽度的平均间距判断：
 * 间距不足 22dp 时只标最高的几根，避免数字重叠。
 */
export function labelMode(
  nonZeroCount: number,
  plotWidthDp: number,
  minGapDp = 22,
): 'all' | 'top' {
  if (nonZeroCount <= 1) {
    return 'all';
  }
  return plotWidthDp / nonZeroCount >= minGapDp ? 'all' : 'top';
}

/** 数值最大的若干根柱子的下标（忽略 0 与空值）。 */
export function topLabelIndices(values: (number | null)[], count = 3): number[] {
  return values
    .map((value, index) => ({ value, index }))
    .filter((item): item is { value: number; index: number } => item.value !== null && item.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, count)
    .map(item => item.index);
}

/**
 * 挑出能容下日期标注的柱子下标：按横轴顺序贪心保留，
 * 与上一个已选柱子像素间距不足 minGapPx 的跳过。
 * 用于「12 号、13 号连记两笔」这类相邻日期，避免日期文字叠在一起。
 */
export function dayLabelIndices(
  indices: number[],
  dayCount: number,
  plotWidth: number,
  minGapPx = 18,
): number[] {
  const step = plotWidth / Math.max(1, dayCount - 1);
  const kept: number[] = [];
  for (const index of [...indices].sort((a, b) => a - b)) {
    const previous = kept[kept.length - 1];
    if (previous === undefined || (index - previous) * step >= minGapPx) {
      kept.push(index);
    }
  }
  return kept;
}


/**
 * 图表随系统字号缩放的几何参数。
 * 字号上限 1.4：再大时 30 天的节点就挤不下，改由文字省略而不是继续加宽。
 */
export function chartMetrics(fontScale: number) {
  const scale = Math.min(Math.max(fontScale, 1), 1.4);
  return {
    scale,
    labelSize: 9 * scale,
    width: 300,
    height: 150 + (scale - 1) * 36,
    left: 26 + (scale - 1) * 18,
    bottom: 29 + (scale - 1) * 18,
  };
}
