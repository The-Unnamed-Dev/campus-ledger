// 账单页的日期与金额纯函数。后端金额是两位小数十进制字符串，前端只做展示与输入校验，
// 权威合计一律使用接口返回的 totals，不用当前页数据重新求和。

export type RangeKey = 'month' | 'week' | 'today' | 'custom';
export const LEDGER_RANGE_OPTIONS: { value: RangeKey; label: string }[] = [
  { value: 'month', label: '本月' }, { value: 'week', label: '近 7 天' },
  { value: 'today', label: '今天' }, { value: 'custom', label: '自定义' },
];
export type LedgerDateRange = { from: string; to: string };
export type Direction = 'income' | 'expense';
export type Scene = 'dine_in' | 'takeout' | 'other';

export const SCENE_LABELS: Record<Scene, string> = {
  dine_in: '堂食',
  takeout: '外卖',
  other: '其他',
};

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad2 = (value: number) => String(value).padStart(2, '0');

// 业务日固定使用 Asia/Shanghai（Spec 03 §4），不读设备本地时区。
export function localDate(date = new Date()): string {
  return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

export function addDays(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function monthStart(value = localDate()): string {
  return `${value.slice(0, 7)}-01`;
}

export function monthEndExclusive(value = localDate()): string {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  return month === 12 ? `${year + 1}-01-01` : `${year}-${pad2(month + 1)}-01`;
}

export function weekStart(value = localDate()): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  return addDays(value, -offset);
}

/** 返回 [from, toExclusive)。to 使用不包含上界，与后端契约一致。 */
export function rangeOf(
  key: RangeKey,
  custom: { from?: string; to?: string } = {},
): { from: string; toExclusive?: string } {
  const today = localDate();
  switch (key) {
    case 'today':
      return { from: today, toExclusive: addDays(today, 1) };
    case 'week':
      // PRD「近 7 天」是今天往前 6 天到今天，不是自然周。
      return { from: addDays(today, -6), toExclusive: addDays(today, 1) };
    case 'custom': {
      // 单边缺失时用对端补齐，保证界面显示与查询范围一致；两端都有但倒置时交换。
      const from = custom.from ?? custom.to ?? monthStart(today);
      const to = custom.to ?? custom.from ?? today;
      const [start, end] = from <= to ? [from, to] : [to, from];
      return { from: start, toExclusive: end === '9999-12-31' ? undefined : addDays(end, 1) };
    }
    case 'month':
    default:
      return { from: monthStart(today), toExclusive: monthEndExclusive(today) };
  }
}

export function weekdayName(value: string): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  return WEEKDAYS[date.getUTCDay()];
}

export function dateTitle(value: string, today: string | null = localDate()): string {
  const [year, month, day] = value.split('-').map(Number);
  const base = `${year}年${month}月${day}日 ${weekdayName(value)}`;
  return value === today ? `${base} · 今天` : base;
}

export function shortDateTitle(value: string, today = localDate()): string {
  const [, month, day] = value.split('-').map(Number);
  const base = `${month}月${day}日 ${weekdayName(value)}`;
  return value === today ? `${base} · 今天` : base;
}

export function monthTitle(month: string): string {
  const [year, value] = month.split('-').map(Number);
  return `${year}年${value}月`;
}

export function shiftMonth(month: string, delta: number): string {
  const [year, value] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, value - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

export function shiftYear(month: string, delta: number): string {
  return `${Number(month.slice(0, 4)) + delta}-${month.slice(5, 7)}`;
}

/** 月历网格：周一开头，前后用 null 补齐到 7 的倍数。 */
export function calendarCells(month: string): (string | null)[] {
  const [year, value] = month.split('-').map(Number);
  const first = new Date(Date.UTC(year, value - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, value, 0)).getUTCDate();
  const cells: (string | null)[] = Array.from({ length: offset }, () => null);
  for (let day = 1; day <= days; day += 1) {
    cells.push(`${month}-${pad2(day)}`);
  }
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

export const WEEK_HEADERS = ['一', '二', '三', '四', '五', '六', '日'];

/** 金额输入校验：空、0、负数、非数字、超过两位小数或超过上限都不通过。 */
export function validateAmount(text: string): { amount?: string; error?: string } {
  const value = text.trim();
  if (!value) return { error: '请输入金额' };
  if (/^[-−]/.test(value)) return { error: '金额必须大于 0' };
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return { error: '金额最多两位小数' };
  const [yuan, cents = ''] = value.split('.');
  const minor = BigInt(yuan) * 100n + BigInt(cents.padEnd(2, '0'));
  if (minor <= 0n) return { error: '金额必须大于 0' };
  if (minor > 999999999999n) return { error: '金额超出上限' };
  return { amount: `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}` };
}

export function signedAmount(direction: Direction, amount: string): string {
  return direction === 'expense' ? `−¥${amount}` : `+¥${amount}`;
}

export function sourceText(source: 'manual' | 'wechat'): string {
  return source === 'wechat' ? '导入' : '手工记账';
}

export function sourceDetailText(source: 'manual' | 'wechat'): string {
  return source === 'wechat' ? '微信账单导入' : '手工记账';
}

export function ratioText(ratioBps: number | null): string | null {
  if (ratioBps === null) return null;
  return `${Math.floor(ratioBps / 100)}%`;
}

export function budgetState(
  ratioBps: number | null,
  overBudget: boolean,
): '未设置' | '状态良好' | '预算偏紧' | '已用满' | '已超支' {
  if (ratioBps === null) return overBudget ? '已超支' : '未设置';
  if (overBudget) return '已超支';
  if (ratioBps >= 10000) return '已用满';
  if (ratioBps >= 8500) return '预算偏紧';
  return '状态良好';
}

export function groupByDate<T extends { occurredOn: string }>(items: T[]) {
  const groups: { date: string; items: T[]; expense: string; income: string }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (!last || last.date !== item.occurredOn) {
      groups.push({ date: item.occurredOn, items: [item], expense: '0.00', income: '0.00' });
    } else {
      last.items.push(item);
    }
  }
  return groups;
}

export function dayTotals(items: { direction: Direction; amount: string }[]) {
  let expense = 0n;
  let income = 0n;
  for (const item of items) {
    const minor = BigInt(item.amount.replace('.', ''));
    if (item.direction === 'expense') expense += minor;
    else income += minor;
  }
  const text = (minor: bigint) => `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
  return { expense: text(expense), income: text(income) };
}

/**
 * 日历格子里的紧凑金额：去掉无意义的尾零（12.50 → 12.5、170.00 → 170）。
 * 去掉尾零后仍超过 maxChars 位时只留整数，避免撑破格子。
 * 精确到分的原值始终保留在无障碍标签里，不靠这个函数传达精度。
 */
export function compactYuan(amount: string | null, maxChars = 5): string {
  if (amount === null) {
    return '';
  }
  const value = Number(amount);
  if (!Number.isFinite(value)) {
    return '';
  }
  const trimmed = String(value);
  return trimmed.length <= maxChars ? trimmed : String(Math.round(value));
}
