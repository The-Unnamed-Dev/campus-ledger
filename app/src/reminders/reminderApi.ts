import type { ApiClient } from '../api/client';

export interface ReminderPreferences {
  dailyLedgerEnabled: boolean;
  budgetEnabled: boolean;
  subscriptionEnabled: boolean;
  plannedExpenseEnabled: boolean;
  /** #104：0～30，null 表示使用内置默认提前量；旧服务不返回该字段。 */
  plannedExpenseLeadDays?: number | null;
  customBudgetPercent: number | null;
  /** #103 之前部署的旧服务不返回该字段，读取端需按默认 3 兜底。 */
  subscriptionLeadDays?: number;
  version: number;
}

export const reminderGroupTitles = {
  week_budget: '周预算预警',
  month_budget: '月预算预警',
  subscription: '订阅续费',
  planned_expense: '计划支出',
} as const;
export type ReminderGroup = keyof typeof reminderGroupTitles;
export const MAX_CONFIRMATION_ITEMS = 500;
export const MAX_DEFERRAL_ITEMS = 500;
export interface PendingReminderGroup {
  group: ReminderGroup;
  items: { id: string; title: string; detail: string }[];
}

export function firstEligibleGroup(groups: PendingReminderGroup[], homeReady: boolean) {
  return groups.find(({ group }) =>
    homeReady || (group !== 'week_budget' && group !== 'month_budget'),
  );
}

export function reminderBusinessDate(instant = new Date()): string {
  // Reminder deferrals follow the current China business day, even when the
  // device or simulator runs in a different time zone.
  return new Date(instant.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function readReminderPreferences(client: ApiClient, signal: AbortSignal) {
  return client.get<ReminderPreferences>('/reminders/preferences', { signal });
}

export function saveReminderPreferences(client: ApiClient, values: ReminderPreferences, signal: AbortSignal) {
  return client.put<ReminderPreferences>('/reminders/preferences', values, { signal });
}

/**
 * 组装保存请求体。两个提前量各自兼容旧后端，且区分「省略」与「显式清空」：
 * - 传 undefined：当前后端不认识该字段（#103 / #104 之前的旧服务），保存时省略，避免 400；
 * - 传 null（仅计划支出）：显式回到内置默认提前量；
 * - 传数字：写入该值。
 */
export function buildReminderPreferencesPayload(
  base: ReminderPreferences,
  changes: {
    customBudgetPercent: number | null;
    subscriptionLeadDays?: number;
    plannedExpenseLeadDays?: number | null;
  },
): ReminderPreferences {
  const payload: ReminderPreferences = { ...base, customBudgetPercent: changes.customBudgetPercent };
  if (changes.subscriptionLeadDays === undefined) delete payload.subscriptionLeadDays;
  else payload.subscriptionLeadDays = changes.subscriptionLeadDays;
  if (changes.plannedExpenseLeadDays === undefined) delete payload.plannedExpenseLeadDays;
  else payload.plannedExpenseLeadDays = changes.plannedExpenseLeadDays;
  return payload;
}

export function listPendingReminders(client: ApiClient, signal: AbortSignal) {
  return client.get<{ groups: PendingReminderGroup[] }>('/reminders/pending', { signal });
}

/**
 * #102：按当前周/月预算进度生成待确认的预算预警，复用 #101 的队列。
 * 请求不带查询参数或请求体；服务端按账号、周期和阈值去重，可安全重复调用。
 */
export function evaluateBudgetAlerts(client: ApiClient, signal: AbortSignal) {
  return client.post<{ evaluated: boolean }>('/reminders/budget-alerts/evaluate', undefined, { signal });
}

/**
 * #103：按已登记订阅与提前量生成待确认的续费提醒。
 * 服务端按「订阅 + 续费日」去重，可安全重复调用，不改订阅本身。
 */
export function evaluateSubscriptionReminders(client: ApiClient, signal: AbortSignal) {
  return client.post<{ evaluated: boolean; created: number }>(
    '/reminders/subscription-reminders/evaluate', undefined, { signal },
  );
}

export async function confirmReminders(client: ApiClient, { group, items }: PendingReminderGroup, signal: AbortSignal) {
  for (let offset = 0; offset < items.length; offset += MAX_CONFIRMATION_ITEMS) {
    const ids = items.slice(offset, offset + MAX_CONFIRMATION_ITEMS).map(({ id }) => id);
    await client.put(`/reminders/groups/${group}/confirmation`, { ids }, { signal });
  }
}

export async function deferReminders(
  client: ApiClient,
  group: ReminderGroup,
  day: string,
  ids: readonly string[],
  signal: AbortSignal,
  onBatchSynced?: (batch: string[]) => void,
): Promise<void> {
  const unique = Array.from(new Set(ids.filter((id) => id.length > 0)));
  for (let offset = 0; offset < unique.length; offset += MAX_DEFERRAL_ITEMS) {
    const batch = unique.slice(offset, offset + MAX_DEFERRAL_ITEMS);
    await client.put(`/reminders/groups/${group}/deferral`, { businessDay: day, ids: batch }, { signal });
    onBatchSynced?.(batch);
  }
}
