import { ConflictException } from '@nestjs/common';
import { parseBusinessDate } from '../ledger/business-date.js';
import { normalizeMerchantValue, validLedgerMerchant, validLedgerNote } from '../ledger/create-entry.dto.js';
import { MAX_ENTRY_AMOUNT_MINOR } from '../ledger/money.js';
import { reviewOf, type ReviewState } from './import-review.js';

export interface ConfirmCandidate {
  readonly sourceKey: string;
  readonly override: boolean;
  readonly amountMinor: bigint;
  readonly direction: 'income' | 'expense';
  readonly occurredOn: string;
  readonly merchant: string | null;
  readonly note: string | null;
  readonly categoryId: string | null;
}

const conflict = (code: string, message: string) => new ConflictException({ code, message });

/** Resolve only explicitly persisted decisions; never infer consent from preview defaults. */
export function confirmCandidate(state: ReviewState): ConfirmCandidate | null {
  if (state.decision !== 'include' && state.decision !== 'skip') {
    throw conflict('IMPORT_DECISION_REQUIRED', '请先明确处理每一行');
  }
  if (state.decision === 'skip') return null;
  const review = reviewOf(state);
  if (!review.eligible || state.sourceKey === null || !/^[a-f0-9]{64}$/.test(state.sourceKey)) {
    throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '存在不可入账的行');
  }
  const { amountMinor, direction, occurredOn, merchant, note, categoryId } = review.effective;
  if (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,11}$/.test(amountMinor)) {
    throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '金额无效');
  }
  const amount = BigInt(amountMinor);
  if (amount > MAX_ENTRY_AMOUNT_MINOR || (direction !== 'income' && direction !== 'expense')) {
    throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '金额或方向无效');
  }
  try { parseBusinessDate(occurredOn); } catch { throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '日期无效'); }
  if ((merchant !== null && typeof merchant !== 'string') || !validLedgerMerchant(merchant)
    || (note !== null && typeof note !== 'string') || !validLedgerNote(note)
    || (categoryId !== null && (typeof categoryId !== 'string' || !/^[a-f0-9]{32}$/.test(categoryId)))) {
    throw conflict('IMPORT_ROW_NOT_ELIGIBLE', '账目内容无效');
  }
  return { sourceKey: state.sourceKey, override: state.duplicateOverride, amountMinor: amount,
    direction, occurredOn: occurredOn!, merchant: normalizeMerchantValue(merchant), note, categoryId };
}
