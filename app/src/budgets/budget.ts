// 周/月预算的纯逻辑：周期、金额输入与展示、状态映射。
// 契约：Spec 04（设置）、Spec 07（进度）；界面：文档仓库 PRD §8。
// 金额全程按十进制字符串和整数分处理，不用浮点元计算或累计。

export type BudgetPeriod = 'week' | 'month';

export interface BudgetAmount {
  amount: string;
  version: number;
}

export interface BudgetProgress {
  spent: string;
  remaining: string | null;
  ratioBps: number | null;
  overBudget: boolean;
}

// GET /budgets 的 data；progress 缺失时表示进度不可用（旧服务），不得当作零支出。
export interface BudgetView {
  period: BudgetPeriod;
  start: string;
  end: string;
  budget: BudgetAmount | null;
  progress?: BudgetProgress;
}

export type BudgetLevel = 'unset' | 'ok' | 'tight' | 'full' | 'over';

export const BUDGET_TIGHT_BPS = 8500; // “预算偏紧”阈值 85%，PRD §8 界面规则
export const BUDGET_MAX = '9999999999.99';

const DAY_MS = 86400000;
const SHANGHAI_OFFSET_MS = 8 * 3600000; // Asia/Shanghai 自 1991 年起无夏令时

// 业务日按固定时区 Asia/Shanghai 计算（Spec 04 §1），不读设备本地时区。
export function businessToday(now: Date = new Date()): string {
  return new Date(now.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function civil(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

function shift(date: string, days: number): string {
  return new Date(civil(date).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

// 周一起的自然周、每月 1 日起的自然月（Spec 04 §1）。
export function periodStart(period: BudgetPeriod, today: string): string {
  if (period === 'month') {
    return `${today.slice(0, 7)}-01`;
  }
  const weekday = civil(today).getUTCDay(); // 0 = 周日
  return shift(today, -((weekday + 6) % 7));
}

export function periodName(period: BudgetPeriod): string {
  return period === 'month' ? '本月' : '本周';
}

const md = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;

// 服务端 end 不含在周期内，展示为最后一天。
export function periodRangeText(start: string, end: string): string {
  return `${md(start)}—${md(shift(end, -1))}`;
}

// 解析用户输入的预算金额，返回可直接提交的规范十进制字符串（Spec 04 §4）。
export function parseBudgetInput(
  input: string,
): { ok: true; amount: string } | { ok: false; error: string } {
  const text = input.trim();
  if (!text) {
    return { ok: false, error: '请输入预算金额' };
  }
  if (/^[-−]/.test(text)) {
    return { ok: false, error: '预算不能为负数' };
  }
  if (/^\d+\.\d{3,}$/.test(text)) {
    return { ok: false, error: '金额最多保留两位小数' };
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) {
    return { ok: false, error: '请输入数字金额，例如 1500 或 1500.50' };
  }
  const integer = match[1].replace(/^0+(?=\d)/, '');
  if (integer.length > 10) {
    return { ok: false, error: '预算不能超过 9,999,999,999.99 元' };
  }
  const amount = match[2] === undefined ? integer : `${integer}.${match[2]}`;
  return { ok: true, amount };
}

// 规范化为两位小数的十进制字符串（不经过浮点）。
function twoDecimals(amount: string): { negative: boolean; integer: string; fraction: string } {
  const negative = amount.startsWith('-');
  const [integer, fraction = ''] = amount.replace(/^-/, '').split('.');
  return {
    negative,
    integer: integer.replace(/^0+(?=\d)/, '') || '0',
    fraction: (fraction + '00').slice(0, 2),
  };
}

// ¥1,079.50；负数显示为 -¥12.00。
export function formatYuan(amount: string): string {
  const { negative, integer, fraction } = twoDecimals(amount);
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const zero = integer === '0' && fraction === '00';
  return `${negative && !zero ? '-' : ''}¥${grouped}.${fraction}`;
}

export function isZeroAmount(amount: string): boolean {
  const { integer, fraction } = twoDecimals(amount);
  return integer === '0' && fraction === '00';
}

// 状态映射：Spec 07 §5 的取值 → PRD §8 的四种已设置状态。
export function budgetLevel(view: BudgetView): BudgetLevel {
  if (!view.budget) {
    return 'unset';
  }
  const progress = view.progress;
  if (!progress) {
    return 'ok';
  }
  if (progress.overBudget) {
    return 'over';
  }
  if (progress.remaining !== null && isZeroAmount(progress.remaining)) {
    return 'full';
  }
  if (progress.ratioBps !== null && progress.ratioBps >= BUDGET_TIGHT_BPS) {
    return 'tight';
  }
  return 'ok';
}

export const LEVEL_TEXT: Record<Exclude<BudgetLevel, 'unset'>, string> = {
  ok: '状态良好',
  tight: '预算偏紧',
  full: '已用满',
  over: '已超支',
};

// 已用百分比文本，取自服务端万分比（向下取整到 0.1%），零预算或未设置时不显示。
export function usedPercentText(ratioBps: number | null): string | null {
  if (ratioBps === null) {
    return null;
  }
  const tenths = Math.floor(ratioBps / 10);
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

// 进度条显示剩余比例（0～100），取自服务端万分比。
export function remainingPercent(ratioBps: number | null): number {
  if (ratioBps === null) {
    return 0;
  }
  return Math.max(0, Math.min(100, (10000 - ratioBps) / 100));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^-?\d+\.\d{2}$/;

// 校验服务端响应形状并确认是所请求的周期；不符时按读取失败处理，不渲染残缺数据。
export function asBudgetView(data: unknown, period: BudgetPeriod, start: string): BudgetView | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const value = data as Record<string, unknown>;
  if (value.period !== period || value.start !== start || typeof value.end !== 'string' || !DATE.test(value.end)) {
    return null;
  }
  const budget = value.budget;
  if (budget !== null) {
    const b = budget as Record<string, unknown> | undefined;
    if (!b || typeof b.amount !== 'string' || !MONEY.test(b.amount) || !Number.isInteger(b.version)) {
      return null;
    }
  }
  const progress = value.progress;
  if (progress !== undefined) {
    const p = progress as Record<string, unknown> | null;
    if (
      !p ||
      typeof p.spent !== 'string' ||
      !MONEY.test(p.spent) ||
      !(p.remaining === null || (typeof p.remaining === 'string' && MONEY.test(p.remaining))) ||
      !(p.ratioBps === null || Number.isInteger(p.ratioBps)) ||
      typeof p.overBudget !== 'boolean'
    ) {
      return null;
    }
  }
  return value as unknown as BudgetView;
}
