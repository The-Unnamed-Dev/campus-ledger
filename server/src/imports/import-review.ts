import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { normalizeMerchantValue, validLedgerMerchant, validLedgerNote } from '../ledger/create-entry.dto.js';
import { parseBusinessDate } from '../ledger/business-date.js';
import { formatMinorAmount, parseEntryAmount } from '../ledger/money.js';
import type { ImportRowProblem, ImportSource, ParsedTransaction } from './import-types.js';

/** Batches staged with this version carry duplicate detection, row review state (#66) and merchant alias snapshots (#68). */
export const REVIEW_STAGING_VERSION = 3;
/** Staging versions this service reviews: #66 batches (no alias snapshot or merchant key) and the current one. */
export const REVIEWABLE_STAGING_VERSIONS: readonly number[] = [2, REVIEW_STAGING_VERSION];
export const SOURCE_TYPE = 'wechat';

export type Direction = 'income' | 'expense';
export type Decision = 'include' | 'skip';
/** Who wrote a decision: the batch default pass (#94) or the user. Stored NULL on rows decided before #94. */
export type DecisionSource = 'auto' | 'user';
export type DuplicateReason = 'in_file' | 'history';

/** Stored preview data (see previewRow). */
export interface StagedPreview {
  readonly kind: 'ready' | 'needs_confirmation' | 'invalid';
  readonly source: ImportSource;
  readonly normalized: ParsedTransaction | null;
  readonly problems: readonly ImportRowProblem[];
  readonly sourceFields: Readonly<Record<string, string>> | null;
  readonly sourceTime: string | null;
}

/** Persisted user corrections. Only explicitly submitted fields are present. */
export interface Corrections {
  amountMinor?: string;
  direction?: Direction;
  occurredOn?: string;
  merchant?: string | null;
  note?: string | null;
  categoryId?: string | null;
}

/** Alias merchant matched when the batch was staged, with the alias version it came from (#68). */
export interface AliasSnapshot {
  readonly merchant: string;
  readonly version: number;
}

export interface ReviewState {
  readonly data: StagedPreview;
  /** Null or absent when no alias matched at upload, or on batches staged before #68. */
  readonly alias?: AliasSnapshot | null;
  readonly sourceKey: string | null;
  readonly duplicate: DuplicateReason | null;
  readonly duplicateOf: number | null;
  readonly duplicateOverride: boolean;
  readonly decision: Decision | null;
  readonly decisionSource?: DecisionSource | null;
  readonly corrections: Corrections | null;
}

export type ReviewBlocker = 'SOURCE_ID_INVALID' | 'UNCORRECTABLE_PROBLEM' | 'CORRECTION_REQUIRED'
  | 'DIRECTION_REQUIRED' | 'AMOUNT_REQUIRED' | 'DUPLICATE_NOT_OVERRIDDEN' | 'CATEGORY_UNAVAILABLE';

/** Facts outside the row that eligibility depends on, checked at read time. */
export interface ReviewContext {
  /** false when the corrected category no longer belongs to the user or no longer matches the effective direction. */
  readonly categoryAvailable?: boolean;
}

export interface Effective {
  readonly amountMinor: string | null;
  readonly direction: Direction | null;
  readonly occurredOn: string | null;
  readonly merchant: string | null;
  readonly note: string | null;
  readonly categoryId: string | null;
}

export interface Review {
  readonly defaultDecision: Decision;
  readonly decision: Decision;
  readonly eligible: boolean;
  readonly blockers: readonly ReviewBlocker[];
  readonly effective: Effective;
  readonly bucket: Bucket;
}

/** Per-row summary bucket; pending buckets are exceptional rows the user has not explicitly decided. */
export type Bucket = 'include' | 'skip' | 'pendingInvalid' | 'pendingConfirmation' | 'pendingDuplicate';
export type ReviewCounts = Record<Bucket, number>;
export const emptyCounts = (): ReviewCounts => ({ include: 0, skip: 0, pendingInvalid: 0, pendingConfirmation: 0, pendingDuplicate: 0 });

/** Only these parser fields map onto editable ledger fields. Problems elsewhere (identifiers, status, cells) are final. */
const CORRECTABLE_FIELDS = new Set(['time', 'amount', 'direction', 'merchant', 'product', 'remark']);
const INVALID_REQUIRED: readonly (keyof Corrections)[] = ['amountMinor', 'direction', 'occurredOn', 'merchant', 'note'];

/**
 * Stable source identity: versioned digest of the validated WeChat transaction id.
 * No secret or configurable salt, so detection survives configuration changes (Spec 05 §5.7).
 */
export function sourceKeyOf(transactionId: string): string {
  return createHash('sha256').update(`wechat-transaction:v1\0${transactionId}`, 'utf8').digest('hex');
}

/**
 * The validated transaction id of a staged row, or null when the parser did not prove it valid.
 * transactionColumn is the sheet column of the transaction id: the parser reports formula and cell-type
 * problems by cell reference only, and the cached value of such a cell is not a proven identity.
 */
export function stagedTransactionId(data: StagedPreview, transactionColumn: string | undefined): string | null {
  if (data.normalized) return data.normalized.transactionId;
  if (!transactionColumn) return null;
  const cell = `${transactionColumn}${data.source.row}`;
  if (data.problems.some((problem) => problem.field === 'transactionId' || problem.cell === cell)) return null;
  const raw = data.sourceFields?.['transactionId'];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  // Re-assert the parser's identifier rules; anything unproven is not a source identity.
  // eslint-disable-next-line no-control-regex -- identifiers cannot contain controls
  return value && value !== '/' && value.length <= 128 && !/\s/.test(value) && !/[\x00-\x1f\x7f-\x9f]/.test(raw) ? value : null;
}

const has = (data: StagedPreview, code: string) => data.problems.some((problem) => problem.code === code);
export const isRefund = (data: StagedPreview) => has(data, 'REFUND_CONFIRMATION_REQUIRED');
export const isNeutral = (data: StagedPreview) => has(data, 'NEUTRAL_CONFIRMATION_REQUIRED');

export function defaultDecision(state: Pick<ReviewState, 'data' | 'duplicate'>): Decision {
  return state.data.kind === 'ready' && state.duplicate === null ? 'include' : 'skip';
}

export function effectiveValues(state: Pick<ReviewState, 'data' | 'corrections' | 'alias'>): Effective {
  const parsed = state.data.kind === 'invalid' || !state.data.normalized ? null : state.data.normalized;
  // Refund direction and amount are only ever the user's choice; never present the parsed values as effective.
  const base = parsed && isRefund(state.data) ? { ...parsed, direction: null, amountMinor: null } : parsed;
  const c = state.corrections ?? {};
  const pick = <K extends keyof Corrections>(key: K, fallback: Corrections[K] | null): Corrections[K] | null =>
    Object.hasOwn(c, key) ? c[key] ?? null : fallback;
  return {
    amountMinor: pick('amountMinor', base?.amountMinor ?? null) as string | null,
    direction: pick('direction', base?.direction ?? null) as Direction | null,
    occurredOn: pick('occurredOn', base?.occurredOn ?? null) as string | null,
    // The user's correction wins, then the alias snapshot taken at upload, then the parsed value (Spec 05 §5.8).
    merchant: pick('merchant', state.alias?.merchant ?? base?.merchant ?? null) as string | null,
    note: pick('note', base?.note ?? null) as string | null,
    categoryId: pick('categoryId', null) as string | null,
  };
}

export function reviewOf(state: ReviewState, context: ReviewContext = {}): Review {
  const { data } = state, c = state.corrections ?? {};
  const blockers: ReviewBlocker[] = [];
  if (state.sourceKey === null) blockers.push('SOURCE_ID_INVALID');
  if (data.kind === 'invalid') {
    if (data.problems.some((problem) => !problem.field || !CORRECTABLE_FIELDS.has(problem.field))) blockers.push('UNCORRECTABLE_PROBLEM');
    else if (INVALID_REQUIRED.some((key) => !Object.hasOwn(c, key))) blockers.push('CORRECTION_REQUIRED');
  } else if (isRefund(data)) {
    // Refunds are ordinary entries with the direction and amount the user chose; never inferred or offset.
    if (!Object.hasOwn(c, 'direction')) blockers.push('DIRECTION_REQUIRED');
    if (!Object.hasOwn(c, 'amountMinor')) blockers.push('AMOUNT_REQUIRED');
  } else if (isNeutral(data) && !Object.hasOwn(c, 'direction')) blockers.push('DIRECTION_REQUIRED');
  if (state.duplicate !== null && !state.duplicateOverride) blockers.push('DUPLICATE_NOT_OVERRIDDEN');
  if (context.categoryAvailable === false && effectiveValues(state).categoryId !== null) blockers.push('CATEGORY_UNAVAILABLE');
  const fallback = defaultDecision(state);
  const decision = state.decision ?? fallback;
  // A default skip only arises on exceptional rows; until the user decides explicitly it stays pending.
  const bucket: Bucket = decision === 'include' ? 'include' : state.decision !== null ? 'skip'
    : state.duplicate !== null ? 'pendingDuplicate' : data.kind === 'invalid' ? 'pendingInvalid' : 'pendingConfirmation';
  return { defaultDecision: fallback, decision, eligible: blockers.length === 0, blockers, effective: effectiveValues(state), bucket };
}

/** Public row view: the stored preview plus ordinal and review; never exposes the source digest. */
export function reviewView(ordinal: number, state: ReviewState, context: ReviewContext = {}) {
  const review = reviewOf(state, context);
  const amount = (minor: string | null) => minor === null ? null : formatMinorAmount(BigInt(minor));
  let corrections: Record<string, unknown> | null = null;
  if (state.corrections !== null) {
    const { amountMinor, ...rest } = state.corrections;
    corrections = amountMinor === undefined ? rest : { amount: amount(amountMinor), ...rest };
  }
  const { amountMinor, ...effective } = review.effective;
  return {
    ...state.data, ordinal,
    review: {
      defaultDecision: review.defaultDecision, decision: review.decision, explicit: state.decision !== null,
      // Rows decided before #94 have no provenance and were all chosen by the user.
      decisionSource: state.decision === null ? null : state.decisionSource ?? 'user',
      auto: state.decisionSource === 'auto',
      duplicate: state.duplicate === null ? null : { reason: state.duplicate, firstOrdinal: state.duplicateOf },
      duplicateOverride: state.duplicateOverride, corrections, merchantAlias: state.alias ?? null,
      effective: { amount: amount(amountMinor), ...effective },
      eligible: review.eligible, blockers: review.blockers,
    },
  };
}

const invalidField = (code: 'INVALID_AMOUNT' | 'INVALID_BUSINESS_DATE' | 'INVALID_DIRECTION' | 'INVALID_REQUEST', field: string) =>
  new BadRequestException({ code, message: '修正内容无效', details: [{ field: `corrections.${field}` }] });

const CORRECTION_FIELDS = ['amount', 'direction', 'occurredOn', 'merchant', 'note', 'categoryId'];

/** Validate submitted corrections with the Spec 03 rules; returns only the submitted fields, normalized. */
export function parseCorrections(value: unknown): Corrections | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidField('INVALID_REQUEST', '*');
  const input = value as Record<string, unknown>, keys = Object.keys(input);
  if (!keys.length || keys.some((key) => !CORRECTION_FIELDS.includes(key))) throw invalidField('INVALID_REQUEST', '*');
  const result: Corrections = {};
  if (Object.hasOwn(input, 'amount')) {
    try { result.amountMinor = parseEntryAmount(input['amount']).toString(); } catch { throw invalidField('INVALID_AMOUNT', 'amount'); }
  }
  if (Object.hasOwn(input, 'direction')) {
    if (input['direction'] !== 'income' && input['direction'] !== 'expense') throw invalidField('INVALID_DIRECTION', 'direction');
    result.direction = input['direction'];
  }
  if (Object.hasOwn(input, 'occurredOn')) {
    try { result.occurredOn = parseBusinessDate(input['occurredOn']); } catch { throw invalidField('INVALID_BUSINESS_DATE', 'occurredOn'); }
  }
  if (Object.hasOwn(input, 'merchant')) {
    const merchant = input['merchant'];
    if (merchant !== null && typeof merchant !== 'string' || !validLedgerMerchant(merchant)) throw invalidField('INVALID_REQUEST', 'merchant');
    result.merchant = normalizeMerchantValue(merchant as string | null);
  }
  if (Object.hasOwn(input, 'note')) {
    const note = input['note'];
    if (note !== null && typeof note !== 'string' || !validLedgerNote(note)) throw invalidField('INVALID_REQUEST', 'note');
    result.note = note === '' ? null : note as string | null;
  }
  if (Object.hasOwn(input, 'categoryId')) {
    const category = input['categoryId'];
    if (category !== null && (typeof category !== 'string' || !/^[a-f0-9]{32}$/.test(category))) throw invalidField('INVALID_REQUEST', 'categoryId');
    result.categoryId = category as string | null;
  }
  return result;
}

/**
 * Normalized raw merchant text used to match personal aliases (#68): NFKC, trimmed, inner whitespace runs folded to
 * one space; case is kept. Null for text that cannot identify a merchant: non-string, empty, the "/" placeholder,
 * control or lone surrogate characters, or beyond the ledger merchant length.
 */
export function normalizeAliasText(value: unknown): string | null {
  if (typeof value !== 'string' || !validLedgerMerchant(value)) return null;
  const text = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
  return text && text !== '/' && validLedgerMerchant(text) ? text : null;
}

/** Versioned digest of normalized raw merchant text; aliases never persist the raw text itself. */
export function aliasKeyOf(text: string): string {
  return createHash('sha256').update(`wechat-merchant:v1\0${text}`, 'utf8').digest('hex');
}

/**
 * Alias key of a freshly parsed row's raw merchant, or null when the parser did not prove the cell usable.
 * merchantColumn is the sheet column of the merchant: formula and cell-type problems are reported by cell only.
 */
export function stagedAliasKey(data: StagedPreview, merchantColumn: string | undefined): string | null {
  let raw: unknown;
  if (data.normalized) raw = data.normalized.merchant;
  else {
    if (!merchantColumn) return null;
    const cell = `${merchantColumn}${data.source.row}`;
    if (data.problems.some((problem) => problem.field === 'merchant' || problem.cell === cell)) return null;
    raw = data.sourceFields?.['merchant'];
  }
  const text = normalizeAliasText(raw);
  return text === null ? null : aliasKeyOf(text);
}

/** Canonical, order-independent encoding of corrections for request fingerprints. */
export function canonicalCorrections(value: Corrections | null | undefined): unknown {
  if (value === undefined) return ['absent'];
  if (value === null) return ['clear'];
  return ['set', ...['amountMinor', 'direction', 'occurredOn', 'merchant', 'note', 'categoryId']
    .map((key) => Object.hasOwn(value, key) ? [key, value[key as keyof Corrections]] : [key])];
}

/**
 * Mark in-file and history duplicates for freshly parsed rows; each row gets exactly one reason.
 * The second and later occurrences of a source in the file are in_file and point at its first row; only that
 * first row can be history. A source both in history and repeated in the file is therefore one history row
 * plus in_file rows pointing at it, and the two counts never overlap.
 */
export function markDuplicates(keys: readonly (string | null)[], history: ReadonlySet<string>) {
  const first = new Map<string, number>();
  return keys.map((key, ordinal) => {
    if (key === null) return { duplicate: null, duplicateOf: null };
    const seen = first.get(key);
    if (seen !== undefined) return { duplicate: 'in_file' as DuplicateReason, duplicateOf: seen };
    first.set(key, ordinal);
    return { duplicate: history.has(key) ? 'history' as DuplicateReason : null, duplicateOf: null };
  });
}
