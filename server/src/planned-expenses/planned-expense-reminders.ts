import { randomUUID } from 'node:crypto';
import { formatMinorAmount } from '../ledger/money.js';

export const PLANNED_EXPENSE_DEFAULT_LEAD_DAYS = 3;
export const PLANNED_EXPENSE_GROUP = 'planned_expense' as const;

/**
 * 事件 ID：32 位小写十六进制的 UUID v8 表示，第 13 位固定 `8`。
 * 与 #101 的 v4、#103 的 v7 区分，运维从 ID 就能看出事件来自哪套存储。
 */
export function newPlannedExpenseEventId(): string {
  const hex = randomUUID().replaceAll('-', '');
  return `${hex.slice(0, 12)}8${hex.slice(13)}`;
}

/** 每期一个稳定键：同一计划改期后是新的期次，旧期次不会被复用。 */
export function plannedExpenseSourceKey(id: string, plannedOn: string): string {
  return `planned:${id}:${plannedOn}`;
}

/** 业务日的整数天偏移，跨月跨年由 UTC 毫秒直接推导，不经过本地时区。 */
export function shiftBusinessDay(day: string, delta: number): string {
  const base = Date.parse(`${day}T00:00:00.000Z`);
  return new Date(base + delta * 86_400_000).toISOString().slice(0, 10);
}

/** `to - from` 的天数差，正数表示 to 在未来。 */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

export interface PlannedExpenseOccurrence {
  sourceKey: string;
  title: string;
  detail: string;
}

/**
 * 计划日的提醒窗口：`plannedOn - leadDays <= today`。逾期仍在内，
 * 直到用户转换或取消，避免过期计划悄悄消失。
 */
export function plannedExpenseOccurrence(
  expense: { id: string; name: string; amountMinor: bigint; plannedOn: string },
  today: string,
  leadDays: number,
): PlannedExpenseOccurrence | null {
  const daysLeft = daysBetween(today, expense.plannedOn);
  if (daysLeft > leadDays) return null;
  const amount = formatMinorAmount(expense.amountMinor);
  const sourceKey = plannedExpenseSourceKey(expense.id, expense.plannedOn);
  if (daysLeft === 0) {
    return {
      sourceKey,
      title: `「${expense.name}」今天计划支出 ¥${amount}`,
      detail: '确认后仅结束本条提醒，计划仍保留，可在之后转为实际支出。',
    };
  }
  if (daysLeft < 0) {
    return {
      sourceKey,
      title: `「${expense.name}」的计划支出已逾期 ${-daysLeft} 天`,
      detail: `原计划 ${expense.plannedOn} 支出 ¥${amount}。确认后仅结束提醒；未发生请取消，避免继续占用预算。`,
    };
  }
  return {
    sourceKey,
    title: `「${expense.name}」将在 ${expense.plannedOn} 支出 ¥${amount}`,
    detail: `还有 ${daysLeft} 天。确认后仅结束本条提醒，计划仍占用当月预算。`,
  };
}
