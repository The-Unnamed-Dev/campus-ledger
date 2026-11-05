import type { LedgerDirection, NormalizedCreateEntry } from './create-entry.dto.js';
import type { NormalizedEditEntry } from './edit-entry.dto.js';
import type { Identity } from '../auth/session.service.js';

export interface LedgerEntryResult {
  readonly id: string;
  readonly amount: string;
  readonly direction: LedgerDirection;
  readonly categoryId: string | null;
  readonly occurredOn: string;
  readonly merchant: string | null;
  readonly note: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LedgerDeleteResult {
  readonly id: string;
  readonly deleted: true;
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
  deleteEntry(ownerId: string, entry: NormalizedEditEntry, now: Date): Promise<LedgerDeleteResult>;
  appendCreateAudit(ownerId: string, entryId: string, now: Date): Promise<void>;
  appendEditAudit(ownerId: string, entryId: string, now: Date): Promise<void>;
  completeCreateEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void>;
  completeEditEntry(requestId: string, ownerToken: string, entryId: string, result: LedgerEntryResult): Promise<void>;
  completeDeleteEntry(requestId: string, ownerToken: string, result: LedgerDeleteResult): Promise<void>;
}

export abstract class LedgerStore {
  abstract transaction<T>(work: (tx: LedgerTransaction) => Promise<T>): Promise<T>;
}
