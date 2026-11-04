import { Injectable } from '@nestjs/common';
import type { Identity } from '../auth/session.service.js';
import type { CreateEntryDto } from './create-entry.dto.js';
import { normalizeCreateRequest } from './create-entry.dto.js';
import { LedgerProblem } from './ledger-problem.js';
import type { LedgerEntryResult } from './ledger-store.js';
import { LedgerStore } from './ledger-store.js';
import {
  CREATE_ENTRY_OPERATION,
  digestIdempotencyKey,
  fingerprintCreateEntry,
} from './ledger-idempotency.js';

export abstract class LedgerRuntime {
  abstract now(): Date;
  abstract id(): string;
}

@Injectable()
export class LedgerService {
  constructor(
    private readonly store: LedgerStore,
    private readonly runtime: LedgerRuntime,
  ) {}

  async create(identity: Identity, key: string, dto: CreateEntryDto): Promise<LedgerEntryResult> {
    const now = this.runtime.now();
    const { entry, mode } = normalizeCreateRequest(dto, now);
    const keyDigest = digestIdempotencyKey(key);
    const fingerprint = fingerprintCreateEntry(entry, mode);
    const ownerId = identity.userId;

    return this.store.transaction(async (tx) => {
      await tx.authorizeWrite(identity);
      const claim = await tx.claimCreateEntry({
        ownerId,
        operation: CREATE_ENTRY_OPERATION,
        keyDigest,
        fingerprint,
        now,
      });

      if (claim.kind === 'replay') return claim.result;
      if (claim.kind === 'conflict') throw new LedgerProblem('IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'in_progress') throw new LedgerProblem('REQUEST_IN_PROGRESS');
      if (claim.kind === 'result_unavailable') throw new LedgerProblem('IDEMPOTENCY_RESULT_UNAVAILABLE');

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
}
