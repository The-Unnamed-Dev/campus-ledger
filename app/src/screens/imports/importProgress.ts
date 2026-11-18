import type { Preview } from './importApi';

export type ReviewCounts = NonNullable<NonNullable<Preview['summary']>['review']>;

/**
 * What is left to decide before the batch can be confirmed (#94).
 * The batch contract requires an explicit decision on every row, so anything still open blocks confirmation.
 */
export interface ReviewProgress {
  /** Rows decided by the batch default pass. */
  auto: number;
  /** Rows decided by the user. */
  manual: number;
  /** Untouched rows the default pass can still decide. */
  pendingAuto: number;
  /** Rows the user edited but never decided: the default pass leaves these alone. */
  pendingEdited: number;
  /** Duplicate, needing-confirmation and unparsable rows with no decision yet. */
  pendingAnomaly: number;
  skipped: number;
  /** Rows expected to become entries once everything is decided. */
  expected: number;
  /** Rows still waiting for a decision; confirmation is blocked while this is positive. */
  remaining: number;
}

export function reviewProgress(review: ReviewCounts): ReviewProgress {  const auto = Math.max(0, review.autoInclude ?? 0);
  const manual = Math.max(0, review.userInclude ?? 0);
  // Older preview payloads have no pending counters; the include total still tells us what is undecided.
  const pendingAuto = Math.max(
    0,
    review.pendingAuto ?? Math.max(0, review.include - auto - manual),
  );
  const pendingEdited = Math.max(0, review.pendingEdited ?? 0);
  const pendingAnomaly =
    Math.max(0, review.pendingDuplicate) +
    Math.max(0, review.pendingConfirmation) +
    Math.max(0, review.pendingInvalid);
  const remaining = pendingAnomaly + pendingAuto + pendingEdited;
  return {
    auto,
    manual,
    pendingAuto,
    pendingEdited,
    pendingAnomaly,
    skipped: Math.max(0, review.skip),
    expected: auto + manual + pendingAuto + pendingEdited,
    remaining,
  };
}

export type ConfirmAction = 'end' | 'blocked' | 'confirm';

/**
 * What the primary button should do. Confirming writes entries, so a batch with nothing to enter is
 * ended instead: the server rejects an empty confirmation with IMPORT_NOTHING_SELECTED.
 */
export function confirmAction(progress: ReviewProgress): ConfirmAction {
  if (progress.expected === 0) return 'end';
  return progress.remaining > 0 ? 'blocked' : 'confirm';
}
