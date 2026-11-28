import type { LedgerDirection, LedgerScene, LedgerSource, NormalizedCreateEntry } from './create-entry.dto.js';
import type { NormalizedEditEntry } from './edit-entry.dto.js';
import type { Identity } from '../auth/session.service.js';

export interface LedgerEntryResult {
  readonly id: string;
  readonly amount: string;
  readonly direction: LedgerDirection;
  readonly categoryId: string | null;
  readonly scene: LedgerScene | null;
  readonly source: LedgerSource;
  readonly occurredOn: string;
  readonly merchant: string | null;
  readonly note: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LedgerDeleteResult {
  readonly id: string;  // original entry id (stable client-facing identity)
  readonly deleted: true;
}

// Internal: carries tombstoneId alongside the public result so completeDeleteEntry
// can persist the right FK without exposing tombstoneId to the HTTP layer.
export interface LedgerDeleteRecord extends LedgerDeleteResult {
  readonly tombstoneId: string;
}

export type IdempotencyClaim =
  | { readonly kind: 'owned'; readonly requestId: string; readonly ownerToken: string }
  | { readonly kind: 'replay'; readonly result: LedgerEntryResult }
  | { readonly kind: 'replay_delete'; readonly result: LedgerDeleteResult }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'result_unavailable' };

export interface ClaimCreateEntryRequest {
  readonly ownerId: string;
  readonly operation: string;
  readonly keyDigest: string;
  readonly fingerprint: string;
  readonly fingerprintFallback?: string;
  readonly now: Date;
}

export interface ClaimEditDeleteRequest {
  readonly ownerId: string;
  readonly keyDigest: string;
  readonly fingerprint: string;
  readonly now: Date;
}

export interface CreateLedgerEntryRecord extends NormalizedCreateEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly now: Date;
}

export interface LedgerTransaction {
  authorizeWrite(identity: Identity): Promise<void>;
  claimCreateEntry(request: ClaimCreateEntryRequest): Promise<IdempotencyClaim>;
  claimEditEntry(request: ClaimEditDeleteRequest): Promise<IdempotencyClaim>;
  claimDeleteEntry(request: ClaimEditDeleteRequest): Promise<IdempotencyClaim>;
  assertCategoryAvailable(ownerId: string, categoryId: string, direction: LedgerDirection): Promise<boolean>;
  createEntry(record: CreateLedgerEntryRecord): Promise<LedgerEntryResult>;
  editEntry(params: { ownerId: string; entry: NormalizedEditEntry; now: Date }): Promise<LedgerEntryResult>;
  deleteEntry(ownerId: string, entry: NormalizedEditEntry, now: Date): Promise<LedgerDeleteRecord>;
  appendCreateAudit(ownerId: string, entryId: string, now: Date): Promise<void>;
  appendEditAudit(ownerId: string, entryId: string, now: Date): Promise<void>;
  completeCreateEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void>;
  completeEditEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void>;
  completeDeleteEntry(requestId: string, ownerToken: string, record: LedgerDeleteRecord): Promise<void>;
}

/**
 * 调用方已开启的事务句柄，由具体存储解释其类型。
 * 只有需要「账本写入与业务写入同事务提交」的场景才传它，其余写入都走 `transaction`。
 */
export type LedgerTransactionScope = unknown;

export abstract class LedgerStore {
  abstract transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T>;

  /**
   * 在调用方事务内执行账本写入。
   *
   * 计划支出转换要求账目、账务追溯、幂等回执与计划终态同一次提交：若账本另开事务，
   * 中途失败就会留下「账目已入账、计划仍占用预算」的部分写入。默认实现直接拒绝，
   * 避免某个存储实现悄悄退化成独立事务。
   */
  transactionOn<T>(_scope: LedgerTransactionScope, _work: (tx: LedgerTransaction) => Promise<T>): Promise<T> {
    return Promise.reject(new Error('该账本存储不支持复用调用方事务'));
  }
}
