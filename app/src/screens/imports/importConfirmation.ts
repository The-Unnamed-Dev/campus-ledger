import * as Keychain from 'react-native-keychain';
import { ApiClient, ApiError } from '../../api/client';
import { validDate } from '../calendar/calendar';
import { getEntry } from '../ledger/ledgerApi';
import { dayTotals, type LedgerDateRange } from '../ledger/ledgerFormat';
import {
  ConfirmationReceipt,
  ConfirmationRequest,
  Preview,
  readConfirmationPage,
} from './importApi';

const idPattern = /^[a-f0-9]{32}$/;
const keyPattern = /^[A-Za-z0-9_-]{32,128}$/;
const invalid = () => new ApiError('INVALID_RESPONSE', '导入数据无法核对');

export type ConfirmationReview = {
  entries: number[];
  duplicateSkips: number;
  specialSkips: number;
  otherSkips: number;
  income: string;
  expense: string;
  dateRange?: LedgerDateRange;
};

function includeDate(range: LedgerDateRange | undefined, date: string | null | undefined): LedgerDateRange | undefined {
  if (typeof date !== 'string' || !validDate(date)) return range;
  if (!range) return { from: date, to: date };
  return { from: date < range.from ? date : range.from, to: date > range.to ? date : range.to };
}

export async function readReceiptDateRange(client: ApiClient, receipt: ConfirmationReceipt, signal: AbortSignal) {
  // Earlier saved confirmations contain entry IDs but no date range. Read the boundary rows.
  const ids = new Set([receipt.entries[0].entryId, receipt.entries[receipt.entries.length - 1].entryId]);
  const entries = await Promise.allSettled([...ids].map(id => getEntry(client, id, signal)));
  return entries.reduce<LedgerDateRange | undefined>((range, entry) =>
    entry.status === 'fulfilled' ? includeDate(range, entry.value?.occurredOn) : range, undefined);
}

export async function reviewConfirmation(
  client: ApiClient,
  preview: Preview,
  signal: AbortSignal,
): Promise<ConfirmationReview> {
  const total = preview.summary?.total ?? -1;
  if (!Number.isInteger(total) || total < 1 || total > 10000) throw invalid();

  const entries: number[] = [];
  const amounts: Parameters<typeof dayTotals>[0] = [];
  let duplicateSkips = 0;
  let specialSkips = 0;
  let otherSkips = 0;
  let dateRange: LedgerDateRange | undefined;
  for (let offset = 0; offset < total; offset += 100) {
    const page = await readConfirmationPage(client, preview, offset, signal);
    if (
      page?.id !== preview.id ||
      page.state !== 'preview_ready' ||
      page.version !== preview.version
    ) {
      throw new ApiError('IMPORT_VERSION_CONFLICT', '请重新核对预览');
    }
    if (!page.confirmationAvailable)
      throw new ApiError('IMPORT_CONFIRM_UNAVAILABLE', '暂时无法确认入账');
    if (
      page.summary?.total !== total ||
      page.rows.length !== Math.min(100, total - offset) ||
      page.nextOffset !== (offset + 100 < total ? offset + 100 : null)
    )
      throw invalid();
    for (const [index, row] of page.rows.entries()) {
      if (row.ordinal !== offset + index || !row.review) throw invalid();
      const review = row.review;
      if (!review.explicit) {
        throw new ApiError(
          'IMPORT_DECISION_REQUIRED',
          `${row.source.sheet} 第 ${row.source.row} 行还没有选择入账或跳过`,
        );
      }
      if (review.decision === 'skip') {
        if (review.duplicate) duplicateSkips++;
        else if (row.kind !== 'ready') specialSkips++;
        else otherSkips++;
        continue;
      }
      if (review.decision !== 'include' || !review.eligible) {
        throw new ApiError(
          'IMPORT_ROW_NOT_ELIGIBLE',
          `${row.source.sheet} 第 ${row.source.row} 行需要重新核对`,
        );
      }
      const { amount, direction, occurredOn } = review.effective;
      if (
        !amount ||
        !/^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(amount) ||
        amount === '0.00' ||
        (direction !== 'income' && direction !== 'expense')
      )
        throw invalid();
      entries.push(row.ordinal);
      amounts.push({ amount, direction });
      dateRange = includeDate(dateRange, occurredOn);
    }
  }
  if (!entries.length)
    throw new ApiError('IMPORT_NOTHING_SELECTED', '请至少选择一行入账');
  return {
    entries,
    duplicateSkips,
    specialSkips,
    otherSkips,
    dateRange,
    ...dayTotals(amounts),
  };
}

export function validateReceipt(
  result: ConfirmationReceipt | undefined,
  request: ConfirmationRequest,
  review?: ConfirmationReview,
): ConfirmationReceipt {
  if (
    result?.id !== request.batchId ||
    result.version !== request.version + 1 ||
    !Array.isArray(result.entries) ||
    !result.entries.length ||
    result.entries.length > 10000
  )
    throw invalid();
  const ordinals = new Set<number>();
  const entries = new Set<string>();
  const evidence = new Set<string>();
  for (const item of result.entries) {
    if (
      !item ||
      !Number.isInteger(item.ordinal) ||
      item.ordinal < 0 ||
      item.ordinal >= 10000 ||
      typeof item.entryId !== 'string' ||
      !idPattern.test(item.entryId) ||
      typeof item.evidenceId !== 'string' ||
      !idPattern.test(item.evidenceId) ||
      typeof item.override !== 'boolean'
    )
      throw invalid();
    ordinals.add(item.ordinal);
    entries.add(item.entryId);
    evidence.add(item.evidenceId);
  }
  if (
    [ordinals, entries, evidence].some(
      ids => ids.size !== result.entries.length,
    ) ||
    (review &&
      (review.entries.length !== ordinals.size ||
        review.entries.some(id => !ordinals.has(id))))
  )
    throw invalid();
  return result;
}

// Keychain stores only the minimal request identity, scoped to the API and authenticated user.
// Serialize read-modify-write across mounted import screens without keeping a copy in memory.
let storageQueue: Promise<unknown> = Promise.resolve();
function queued<T>(operation: () => Promise<T>): Promise<T> {
  const result = storageQueue.then(operation);
  storageQueue = result.catch(() => undefined);
  return result;
}

export function importRequestStore<T extends ConfirmationRequest>(
  baseUrl: string,
  userId: string,
  operation: 'confirm' | 'alias',
  validate: (request: T) => boolean,
) {
  const service = `campus-ledger:import-${operation}:${encodeURIComponent(
    baseUrl,
  )}:${encodeURIComponent(userId)}`;
  async function read(): Promise<T | undefined> {
    const value = await Keychain.getGenericPassword({ service });
    if (!value) return;
    const request: T = JSON.parse(value.password);
    if (
      value.username !== userId ||
      typeof request?.batchId !== 'string' ||
      !idPattern.test(request.batchId) ||
      typeof request.key !== 'string' ||
      !keyPattern.test(request.key) ||
      !Number.isInteger(request.version) ||
      request.version < 1 ||
      request.version >= 2147483647 ||
      !validate(request)
    )
      throw invalid();
    return request;
  }
  return {
    read: () => queued(read),
    reserve: (request: T, current: () => boolean) =>
      queued(async () => {
        const existing = await read();
        if (existing || !current()) return existing;
        const result = await Keychain.setGenericPassword(
          userId,
          JSON.stringify(request),
          {
            service,
            storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
            securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
            accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
          },
        );
        if (!result) throw new Error('无法安全保存确认请求');
        return request;
      }),
    clear: (request: T) =>
      queued(async () => {
        const existing = await read();
        if (
          existing?.key === request.key &&
          existing.batchId === request.batchId &&
          existing.version === request.version &&
          !(await Keychain.resetGenericPassword({ service }))
        ) {
          throw new Error('无法清除已核对的确认请求');
        }
      }),
  };
}

export function confirmationStore(baseUrl: string, userId: string) {
  return importRequestStore<
    ConfirmationRequest & { review?: ConfirmationReview }
  >(baseUrl, userId, 'confirm', ({ review }) => {
    if (review === undefined) return true;
    return (
      !!review &&
      Array.isArray(review.entries) &&
      review.entries.length > 0 &&
      review.entries.length <= 10000 &&
      review.entries.every(
        (value, index, entries) =>
          Number.isInteger(value) &&
          value >= 0 &&
          value < 10000 &&
          (index === 0 || entries[index - 1] < value),
      ) &&
      [review.duplicateSkips, review.specialSkips, review.otherSkips].every(
        count => Number.isInteger(count) && count >= 0,
      ) &&
      review.entries.length +
        review.duplicateSkips +
        review.specialSkips +
        review.otherSkips <=
        10000 &&
      [review.income, review.expense].every(
        amount =>
          typeof amount === 'string' && /^\d{1,14}\.\d{2}$/.test(amount),
      ) &&
      (review.dateRange === undefined ||
        (review.dateRange && typeof review.dateRange.from === 'string' && typeof review.dateRange.to === 'string' &&
          validDate(review.dateRange.from) && validDate(review.dateRange.to) && review.dateRange.from <= review.dateRange.to))
    );
  });
}
