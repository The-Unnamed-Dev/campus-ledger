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

export interface CreateAnchor {
  id: string;
  signature: string;
}

/**
 * 登记锚点：内容相同就沿用 id，让结果未知的重试不会变成第二条订阅；内容一变就换新 id。
 * 登记成功后必须调用 releaseCreateAnchor 作废锚点——否则下一次独立登记即使内容完全相同，
 * 也会带着旧 id 被服务端当成重放，界面关闭但列表里不会多出这一条。
 */
export function nextCreateAnchor(current: CreateAnchor, signature: string, nextId: () => string): CreateAnchor {
  return current.signature === signature ? current : { id: nextId(), signature };
}

/** 上一条订阅已经落地，下一次登记是新的实体。 */
export function releaseCreateAnchor(nextId: () => string): CreateAnchor {
  return { id: nextId(), signature: '' };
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

export function removeSubscription(client: ApiClient, item: Subscription, signal: AbortSignal) {
  return client.post<{ deleted: true; version: number }>(
    `/subscriptions/${encodeURIComponent(item.id)}/delete`, { version: item.version }, { signal, expectedStatus: 200 },
  );
}
