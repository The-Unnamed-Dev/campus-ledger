import type { LedgerDirection, NormalizedCreateEntry } from './create-entry.dto.js';
import type { Identity } from '../auth/session.service.js';

export interface LedgerEntryResult {
  readonly id: string;
  readonly amount: string;
  readonly direction: LedgerDirection;
  readonly categoryId: string | null;
  readonly occurredOn: string;
  readonly note: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type IdempotencyClaim =
  | { readonly kind: 'owned'; readonly requestId: string; readonly ownerToken: string }
  | { readonly kind: 'replay'; readonly result: LedgerEntryResult }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'result_unavailable' };

export interface ClaimCreateEntryRequest {
  readonly ownerId: string;
  readonly operation: string;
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
  assertCategoryAvailable(ownerId: string, categoryId: string, direction: LedgerDirection): Promise<boolean>;
  createEntry(record: CreateLedgerEntryRecord): Promise<LedgerEntryResult>;
  appendCreateAudit(ownerId: string, entryId: string, now: Date): Promise<void>;
  completeCreateEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void>;
}

export abstract class LedgerStore {
  abstract transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T>;
}
