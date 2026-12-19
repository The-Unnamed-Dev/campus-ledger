import { ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { formatMinorAmount } from '../ledger/money.js';
import type { BudgetCycle } from './budget-input.js';

export function budgetPeriodKey(userId: string, cycle: BudgetCycle) {
  return { userId, period: cycle.period, startOn: new Date(`${cycle.start}T00:00:00.000Z`) };
}

/** 与预算查询共用有效支出口径，结果以文本传回以保留整数精度。 */
export async function readSpentMinor(tx: Prisma.TransactionClient, userId: string, cycle: BudgetCycle): Promise<bigint> {
  const rows = await tx.$queryRaw<unknown>(Prisma.sql`
    SELECT /*+ MAX_EXECUTION_TIME(4000) */
      CAST(COALESCE(SUM(amount_minor), 0) AS CHAR) AS spentMinor
    FROM ledger_entries
    WHERE user_id = ${userId}
      AND direction = 'expense'
      AND occurred_on >= ${cycle.start}
      AND occurred_on < ${cycle.end}`);
  const value = Array.isArray(rows) && rows.length === 1
    ? (rows[0] as { spentMinor?: unknown } | null | undefined)?.spentMinor
    : undefined;
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new ServiceUnavailableException('预算聚合结果格式异常');
  }
  return BigInt(value);
}

/** #104：计划支出占用额度 = 本周期内仍未转换、未取消的计划金额合计。 */
export async function readPlannedMinor(tx: Prisma.TransactionClient, userId: string, cycle: BudgetCycle): Promise<bigint> {
  const rows = await tx.$queryRaw<unknown>(Prisma.sql`
    SELECT /*+ MAX_EXECUTION_TIME(4000) */
      CAST(COALESCE(SUM(amount_minor), 0) AS CHAR) AS plannedMinor
    FROM planned_expenses
    WHERE user_id = ${userId}
      AND status = 'planned'
      AND deleted_at IS NULL
      AND planned_on >= ${cycle.start}
      AND planned_on < ${cycle.end}`);
  const value = Array.isArray(rows) && rows.length === 1
    ? (rows[0] as { plannedMinor?: unknown } | null | undefined)?.plannedMinor
    : undefined;
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new ServiceUnavailableException('预算聚合结果格式异常');
  }
  return BigInt(value);
}

/** 进度比例以万分比表示：10000 为正好用满预算。 */
const RATIO_SCALE = 10_000n;
/**
 * 超预算时比例仍然有意义，但极端值（预算 0.01 元、支出接近单笔上限）会超出
 * JavaScript 安全整数。超过 100 倍预算后不再区分倍数，统一封顶为 1000000，
 * 前端据此也只需处理到 10000%。
 */
const RATIO_CAP_BPS = 1_000_000n;

export interface BudgetAllocation {
  /** #104：本周期计划支出占用合计，没有计划时为 "0.00"。 */
  planned: string;
  /** 预算减去「支出 + 计划」；未设置预算时为 null，超预算时为负数。 */
  remaining: string | null;
  /** 占用总额占预算的万分比，向下取整；未设置预算或零预算时为 null。 */
  ratioBps: number | null;
  /** 是否已超出预算（支出 + 计划）。未设置预算时恒为 false。 */
  overBudget: boolean;
}

export interface BudgetProgress {
  /** 本周期有效支出合计，两位小数的十进制字符串。 */
  spent: string;
  /** 预算减去已支出；未设置预算时为 null，超预算时为负数。 */
  remaining: string | null;
  /** 已支出占预算的万分比，向下取整；未设置预算或零预算时为 null。 */
  ratioBps: number | null;
  /** 是否已超出预算（只看实际支出）。未设置预算时恒为 false。 */
  overBudget: boolean;
  /**
   * #104：只有带 `x-budget-include-planned: true` 的月查询才返回。
   * 缺失表示服务不提供该能力，`planned` 为 "0.00" 才表示确实没有计划占用。
   */
  allocation?: BudgetAllocation;
}

function ratioOf(amountMinor: bigint | null, usedMinor: bigint) {
  const overBudget = amountMinor !== null && usedMinor > amountMinor;
  const remaining = amountMinor === null ? null : formatMinorAmount(amountMinor - usedMinor);
  let ratioBps: number | null = null;
  if (amountMinor !== null && amountMinor !== 0n) {
    const raw = (usedMinor * RATIO_SCALE) / amountMinor;
    ratioBps = Number(raw > RATIO_CAP_BPS ? RATIO_CAP_BPS : raw);
  }
  return { remaining, ratioBps, overBudget };
}

/**
 * 按 Spec 07 计算预算进度。金额全程使用整数分，比例由 BigInt 整除得到，
 * 不经过浮点元，也不存在零预算除零路径。
 *
 * Spec 13 §3.2：`progress` 原有字段始终按实际支出计算，计划占用单独放在
 * `allocation` 里，只有调用方明确要求（计划金额不为 undefined）时才计算。
 */
export function presentProgress(amountMinor: bigint | null, spentMinor: bigint,
  plannedMinor?: bigint): BudgetProgress {
  const progress = { spent: formatMinorAmount(spentMinor), ...ratioOf(amountMinor, spentMinor) };
  if (plannedMinor === undefined) return progress;
  // 转换后计划与支出互换，同一笔金额不会同时出现在两个口径里。
  const occupiedMinor = spentMinor + plannedMinor;
  return { ...progress, allocation: { planned: formatMinorAmount(plannedMinor), ...ratioOf(amountMinor, occupiedMinor) } };
}
