import type { ApiClient } from '../api/client';

export type SubscriptionCycle = 'monthly' | 'quarterly' | 'yearly';

export interface Subscription {
  id: string;
  name: string;
  amount: string;
  cycle: SubscriptionCycle;
  nextRenewalOn: string;
  leadDays: number | null;
  note: string | null;
  enabled: boolean;
  version: number;
}

export const subscriptionCycles: { value: SubscriptionCycle; label: string }[] = [
  { value: 'monthly', label: '每月' },
  { value: 'quarterly', label: '每季度' },
  { value: 'yearly', label: '每年' },
];

export function cycleLabel(cycle: SubscriptionCycle): string {
  return subscriptionCycles.find((item) => item.value === cycle)?.label ?? cycle;
}

export interface SubscriptionDraft {
  name: string;
  amount: string;
  cycle: SubscriptionCycle;
  nextRenewalOn: string;
  leadDays: number | null;
  note: string | null;
}

export interface SubscriptionPatch extends Partial<SubscriptionDraft> {
  version: number;
  enabled?: boolean;
}

export function listSubscriptions(client: ApiClient, signal: AbortSignal) {
  return client.get<{ items: Subscription[] }>('/subscriptions', { signal });
}

/**
 * id 由调用方生成并在同一次草稿的重试间保持不变；服务端据此判定重放，
 * 网络失败后重试不会产生两条订阅。草稿内容变化时应换新 id。
 */
export function createSubscription(
  client: ApiClient, id: string, draft: SubscriptionDraft, signal: AbortSignal,
) {
  return client.post<Subscription>('/subscriptions', { id, ...draft }, { signal });
}

export function updateSubscription(
  client: ApiClient, id: string, patch: SubscriptionPatch, signal: AbortSignal,
) {
  return client.patch<Subscription>(`/subscriptions/${encodeURIComponent(id)}`, patch, { signal });
}

export function cancelSubscription(client: ApiClient, id: string, version: number, signal: AbortSignal) {
  return client.delete<{ canceled: true; version: number }>(`/subscriptions/${encodeURIComponent(id)}`, {
    signal,
    headers: { 'X-Subscription-Version': String(version) },
  });
}
