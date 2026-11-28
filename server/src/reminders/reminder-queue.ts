import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';
import type { ReminderGroup } from '../generated/prisma/enums.js';
import { invalidReminder, MAX_CUSTOM_BUDGET_PERCENT } from './reminder-input.js';

export interface ReminderQueueInput {
  userId: string;
  group: ReminderGroup;
  sourceKey: string;
  title: string;
  detail: string;
  budgetPercent?: number;
  /** #104：计划支出事件带上计划 ID，改期或取消时据此撤回旧事件。 */
  plannedExpenseId?: string;
}

export function isBudgetGroup(group: ReminderGroup): boolean {
  return group === 'week_budget' || group === 'month_budget';
}

export function reminderSourceKeyHash(sourceKey: string): string {
  return createHash('sha256').update(sourceKey).digest('hex');
}

/**
 * 生产方的唯一写入口。`sourceKey` 是稳定的业务发生标识，唯一键保证重放不产生第二条；
 * 已确认的事件保留同一标识，因此不会被重新放回队列。
 */
export async function enqueueReminder(
  client: Prisma.TransactionClient,
  { userId, group, sourceKey, title, detail, budgetPercent, plannedExpenseId }: ReminderQueueInput,
): Promise<{ id: string; created: boolean }> {
  if (!sourceKey.trim() || sourceKey.length > 512 || !title.trim() || title.length > 120 ||
      !detail.trim() || detail.length > 280 ||
      (budgetPercent !== undefined && (!isBudgetGroup(group) || !Number.isInteger(budgetPercent) ||
        budgetPercent < 1 || budgetPercent > MAX_CUSTOM_BUDGET_PERCENT)) ||
      (plannedExpenseId !== undefined && group !== 'planned_expense')) {
    throw invalidReminder();
  }
  const sourceKeyHash = reminderSourceKeyHash(sourceKey);
  try {
    const event = await client.reminderEvent.create({
      data: {
        id: randomUUID().replaceAll('-', ''), userId, group, sourceKeyHash, title, detail, budgetPercent,
        ...(plannedExpenseId === undefined ? {} : { plannedExpenseId }),
      },
      select: { id: true },
    });
    return { id: event.id, created: true };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const existing = await client.reminderEvent.findUniqueOrThrow({
      where: { userId_group_sourceKeyHash: { userId, group, sourceKeyHash } }, select: { id: true },
    });
    return { id: existing.id, created: false };
  }
}
