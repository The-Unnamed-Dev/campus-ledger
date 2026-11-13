import { Inject, Injectable } from '@nestjs/common';
import type { Identity } from '../auth/session.service.js';
import type { CreateEntryDto } from './create-entry.dto.js';
import { normalizeCreateRequest } from './create-entry.dto.js';
import { LEDGER_CAPABILITY, type LedgerCapability } from './ledger-capability.js';
import { LedgerProblem } from './ledger-problem.js';
import type { LedgerDeleteResult, LedgerEntryResult } from './ledger-store.js';
import { LedgerStore } from './ledger-store.js';
import {
  CREATE_ENTRY_OPERATION,
  digestIdempotencyKey,
  fingerprintCreateEntry,
  fingerprintCreateEntryV2,
  fingerprintDeleteEntry,
  fingerprintEditEntry,
} from './ledger-idempotency.js';
import type { NormalizedEditEntry } from './edit-entry.dto.js';

export abstract class LedgerRuntime {
  abstract now(): Date;
  abstract id(): string;
}

@Injectable()
export class LedgerService {
  constructor(
    private readonly store: LedgerStore,
    private readonly runtime: LedgerRuntime,
    @Inject(LEDGER_CAPABILITY) private readonly capability: LedgerCapability,
  ) {}

  async create(identity: Identity, key: string, dto: CreateEntryDto): Promise<LedgerEntryResult> {
    // §7.4.2: gate closed → reject any request that includes fields legacy instances
    // would treat as unknown (merchant, scene), for mixed-deployment safety.
    if (!this.capability.mutationsEnabled && (dto.merchant !== undefined || dto.scene !== undefined)) {
      throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');
    }

    const now = this.runtime.now();
    const { entry, mode } = normalizeCreateRequest(dto, now);

    const keyDigest = digestIdempotencyKey(key);
    const fingerprint = this.capability.mutationsEnabled
      ? fingerprintCreateEntryV2(entry, mode)
      : fingerprintCreateEntry(entry, mode);
    // §7.1.9: when gate is open and no merchant, also try v1 fingerprint for backward compat
    const fingerprintFallback = (this.capability.mutationsEnabled && entry.merchant === null)
      ? fingerprintCreateEntry(entry, mode)
      : undefined;
    const ownerId = identity.userId;

    return this.store.transaction(async (tx) => {
      await tx.authorizeWrite(identity);
      const claim = await tx.claimCreateEntry({
        ownerId,
        operation: CREATE_ENTRY_OPERATION,
        keyDigest,
        fingerprint,
        fingerprintFallback,
        now,
      });

      if (claim.kind === 'replay') return claim.result;
      if (claim.kind === 'conflict') throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'in_progress') throw new LedgerProblem('REQUEST_IN_PROGRESS');
      if (claim.kind === 'result_unavailable') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');
      // §9.3.8: same-payload key whose entry was subsequently deleted → result is gone
      if (claim.kind === 'replay_delete') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');

      if (entry.categoryId !== null &&
        !(await tx.assertCategoryAvailable(ownerId, entry.categoryId, entry.direction))) {
        throw new LedgerProblem('CATEGORY_UNAVAILABLE');
      }

      const result = await tx.createEntry({ ...entry, id: this.runtime.id(), ownerId, now });
      await tx.appendCreateAudit(ownerId, result.id, now);
      await tx.completeCreateEntry(claim.requestId, claim.ownerToken, result.id, result);
      return result;
    });
  }

  async edit(identity: Identity, entryId: string, key: string, raw: NormalizedEditEntry): Promise<LedgerEntryResult> {
    if (!this.capability.mutationsEnabled) throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');

    const now = this.runtime.now();
    const entry: NormalizedEditEntry = { ...raw, entryId };
    const keyDigest = digestIdempotencyKey(key);
    const fingerprint = fingerprintEditEntry({
      entryId,
      clientVersion: entry.clientVersion,
      amount: entry.amount,
      direction: entry.direction,
      categoryId: entry.categoryId,
      occurredOn: entry.occurredOn,
      merchant: entry.merchant,
      note: entry.note,
      scene: entry.scene,
    });
    const ownerId = identity.userId;

    return this.store.transaction(async (tx) => {
      await tx.authorizeWrite(identity);
      const claim = await tx.claimEditEntry({ ownerId, keyDigest, fingerprint, now });

      if (claim.kind === 'replay') return claim.result;
      if (claim.kind === 'conflict') throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'in_progress') throw new LedgerProblem('REQUEST_IN_PROGRESS');
      if (claim.kind === 'result_unavailable') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');
      // §9.3.8: same-payload key whose entry was subsequently deleted → result is gone
      if (claim.kind === 'replay_delete') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');

      // Only validate category when direction is explicitly submitted; otherwise the
      // composite FK (categoryId, userId, direction) on ledger_entries enforces correctness
      // at DB level (P2003 → CATEGORY_UNAVAILABLE). Using 'income' as a fallback when the
      // actual direction is unknown would incorrectly reject valid expense categories.
      if (entry.categoryId !== undefined && entry.categoryId !== null && entry.direction !== undefined) {
        if (!(await tx.assertCategoryAvailable(ownerId, entry.categoryId, entry.direction))) {
          throw new LedgerProblem('CATEGORY_UNAVAILABLE');
        }
      }

      const result = await tx.editEntry({ ownerId, entry, now });
      await tx.appendEditAudit(ownerId, result.id, now);
      await tx.completeEditEntry(claim.requestId, claim.ownerToken, result.id, result);
      return result;
    });
  }

  async delete(identity: Identity, entryId: string, key: string, clientVersion: number): Promise<LedgerDeleteResult> {
    if (!this.capability.mutationsEnabled) throw new LedgerProblem('LEDGER_TEMPORARILY_UNAVAILABLE');

    const now = this.runtime.now();
    const keyDigest = digestIdempotencyKey(key);
    const fingerprint = fingerprintDeleteEntry(entryId, clientVersion);
    const ownerId = identity.userId;
    const deleteEntry: NormalizedEditEntry = {
      entryId,
      clientVersion,
      amount: undefined,
      direction: undefined,
      categoryId: undefined,
      occurredOn: undefined,
      merchant: undefined,
      note: undefined,
      scene: undefined,
    };

    return this.store.transaction(async (tx) => {
      await tx.authorizeWrite(identity);
      const claim = await tx.claimDeleteEntry({ ownerId, keyDigest, fingerprint, now });

      if (claim.kind === 'replay_delete') return claim.result;
      if (claim.kind === 'replay') throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'conflict') throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'in_progress') throw new LedgerProblem('REQUEST_IN_PROGRESS');
      if (claim.kind === 'result_unavailable') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');

      const record = await tx.deleteEntry(ownerId, deleteEntry, now);
      await tx.completeDeleteEntry(claim.requestId, claim.ownerToken, record);
      return { id: record.id, deleted: true as const };
    });
  }
}
