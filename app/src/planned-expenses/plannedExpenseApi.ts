import type { ApiClient } from '../api/client';

export type PlannedExpenseStatus = 'planned' | 'converted' | 'canceled';

export interface PlannedExpense {
  id: string;
  name: string;
  amount: string;
  plannedOn: string;
  categoryId: string | null;
  note: string | null;
  status: PlannedExpenseStatus;
  convertedEntryId: string | null;
  version: number;
}

export interface PlannedExpenseDraft {
  id: string;
  name: string;
  amount: string;
  plannedOn: string;
  categoryId?: string | null;
  note?: string | null;
}

export interface PlannedExpensePatch {
  version: number;
  name?: string;
  amount?: string;
  plannedOn?: string;
  categoryId?: string | null;
  note?: string | null;
}

/** 转换请求：`occurredOn` 是账目的实际业务日，省略时取计划日（Spec 13 §4.1）。 */
export interface PlannedExpenseConversion {
  version: number;
  amount?: string;
  occurredOn?: string;
  categoryId?: string | null;
  note?: string | null;
}

export interface ConvertedEntry {
  id: string;
  amount: string;
  direction: 'expense';
  categoryId: string | null;
  occurredOn: string;
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** 客户端稳定 ID：同一份草稿重试沿用它，服务端据此判重放还是冲突。 */
export function newPlannedExpenseId(): string {
  const bytes = new Uint8Array(16);
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 计划支出按北京业务日归属月份，与记账口径一致。 */
export function plannedBusinessToday(instant = new Date()): string {
  return new Date(instant.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function listPlannedExpenses(client: ApiClient, signal: AbortSignal) {
  return client.get<{ items: PlannedExpense[] }>('/planned-expenses', { signal });
}

export function createPlannedExpense(client: ApiClient, draft: PlannedExpenseDraft, signal: AbortSignal) {
  return client.post<PlannedExpense>('/planned-expenses', draft, { signal });
}

export function updatePlannedExpense(client: ApiClient, id: string, patch: PlannedExpensePatch, signal: AbortSignal) {
  return client.patch<PlannedExpense>(`/planned-expenses/${id}`, patch, { signal });
}

export function cancelPlannedExpense(client: ApiClient, id: string, version: number, signal: AbortSignal) {
  return client.delete<{ canceled: boolean; version: number }>(`/planned-expenses/${id}`, {
    signal, headers: { 'x-planned-expense-version': String(version) },
  });
}

export function convertPlannedExpense(client: ApiClient, id: string, patch: PlannedExpenseConversion, signal: AbortSignal) {
  return client.post<{ planned: PlannedExpense; entry: ConvertedEntry | null }>(
    `/planned-expenses/${id}/convert`, patch, { signal },
  );
}

/** 前台恢复时生成到期提醒；服务端按期次去重，可安全重复调用。 */
export function evaluatePlannedExpenseReminders(client: ApiClient, signal: AbortSignal) {
  return client.post<{ evaluated: boolean; created: number }>(
    '/reminders/planned-expenses/evaluate', undefined, { signal },
  );
}

export type PlannedExpenseAction = 'edit' | 'convert' | 'cancel';

/**
 * 每个状态允许的操作，界面据此决定按钮，避免点下去才被服务端拒绝。
 * 已取消与已转换都是终态（Spec 13 §5）；撤销已入账的支出去账本删除。
 */
export function plannedExpenseActions(status: PlannedExpenseStatus): readonly PlannedExpenseAction[] {
  return status === 'planned' ? ['edit', 'convert', 'cancel'] : [];
}

/** 列表展示用的到期状态：逾期、今天、N 天后。 */
export function plannedDueLabel(plannedOn: string, today: string): { label: string; urgent: boolean } {
  const days = Math.round(
    (Date.parse(`${plannedOn}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / 86_400_000,
  );
  if (!Number.isFinite(days)) return { label: '', urgent: false };
  if (days < 0) return { label: `已逾期 ${-days} 天`, urgent: true };
  if (days === 0) return { label: '今天', urgent: true };
  if (days <= 7) return { label: `${days} 天后`, urgent: true };
  return { label: `${days} 天后`, urgent: false };
}

export function plannedStatusLabel(status: PlannedExpenseStatus): string {
  if (status === 'converted') return '已转为支出';
  if (status === 'canceled') return '已取消';
  return '计划中';
}
