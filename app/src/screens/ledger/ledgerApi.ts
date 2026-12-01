import type { ApiClient } from '../../api/client';
import type { CreateEntryBody } from './addEntry';
import { monthEndExclusive, monthStart, type Direction, type Scene } from './ledgerFormat';

export type LedgerSource = 'manual' | 'wechat';
export interface InstallmentPeriod {
  batchId: string;
  periodIndex: number;
  periodCount: number;
}

export interface LedgerEntry {
  id: string;
  amount: string;
  direction: Direction;
  categoryId: string | null;
  scene: Scene | null;
  source: LedgerSource;
  occurredOn: string;
  merchant: string | null;
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  installment?: InstallmentPeriod | null;
}

export interface InstallmentBody {
  totalAmount: string;
  periodCount: number;
  firstOccurredOn: string;
  categoryId: string | null;
  note: string | null;
}

export interface InstallmentResult {
  batchId: string;
  totalAmount: string;
  periodCount: number;
  entries: Array<LedgerEntry & { installment: InstallmentPeriod }>;
}

export function createInstallment(
  client: ApiClient, body: InstallmentBody, key: string, signal?: AbortSignal,
) {
  return client.post<InstallmentResult>('/ledger/installments', body, {
    headers: { 'Idempotency-Key': key }, signal, expectedStatus: 201,
  });
}

export interface LedgerPage {
  items: LedgerEntry[];
  nextCursor: string | null;
  totalCount: number;
  totals: { income: string; expense: string; balance: string };
}

export interface Category {
  id: string;
  name: string;
  icon: string;
  direction: Direction;
  isPreset: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Overview {
  period: 'month' | 'year';
  year: number;
  month?: number;
  start: string;
  endInclusive: string;
  granularity: 'day' | 'month';
  totals: { income: string; expense: string; balance: string };
  trend: { bucket: string; income: string; expense: string; balance: string }[];
}

export interface CategoryShare {
  period: 'month' | 'year';
  year: number;
  month?: number;
  start: string;
  endInclusive: string;
  direction: Direction;
  total: string;
  categories: {
    categoryId: string | null;
    name: string | null;
    amount: string;
    shareBps: number;
  }[];
}

export interface CalendarDay {
  date: string;
  inRange: boolean;
  income: string | null;
  expense: string | null;
  balance: string | null;
}

export interface CalendarResult {
  month: string;
  filters: { from: string | null; to: string | null; direction: Direction | null };
  totals: { income: string; expense: string; balance: string };
  days: CalendarDay[];
}

export interface Budget {
  period: 'month' | 'week';
  start: string;
  end: string;
  budget: { amount: string; version: number } | null;
  progress: {
    spent: string;
    remaining: string | null;
    ratioBps: number | null;
    overBudget: boolean;
  };
}

export interface ListQuery {
  from: string;
  to?: string;
  direction?: Direction;
  categoryId?: string | null;
  limit: number;
  cursor?: string;
}

function query(params: Record<string, string | number | null | undefined>): string {
  const values = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
  return values.length ? `?${values.join('&')}` : '';
}

export function listEntries(client: ApiClient, input: ListQuery, signal?: AbortSignal) {
  return client.get<LedgerPage>(`/ledger/entries${query({
    from: input.from,
    to: input.to,
    direction: input.direction,
    categoryId: input.categoryId === undefined ? undefined
      : input.categoryId === null ? 'uncategorized' : input.categoryId,
    limit: input.limit,
    cursor: input.cursor,
  })}`, { signal });
}

export function getEntry(client: ApiClient, id: string, signal?: AbortSignal) {
  return client.get<LedgerEntry>(`/ledger/entries/${encodeURIComponent(id)}`, { signal });
}

export function listCategories(client: ApiClient, signal?: AbortSignal) {
  return client.get<Category[]>('/categories', { signal });
}

/** #38 的 CategoryIcon 枚举，PRD §10 新建分类时可选的内置图标。 */
export type CategoryIcon =
  | 'food' | 'transport' | 'shopping' | 'study' | 'entertainment' | 'housing'
  | 'health' | 'salary' | 'scholarship' | 'gift' | 'other';

export interface CreateCategoryBody {
  name: string;
  icon: CategoryIcon;
  direction: Direction;
}

export function createCategory(
  client: ApiClient,
  body: CreateCategoryBody,
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return client.post<Category>('/categories', body, {
    signal,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export function deleteCategory(
  client: ApiClient,
  id: string,
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return client.delete<{ id: string; deleted: true }>(`/categories/${encodeURIComponent(id)}`, {
    signal,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

/** 该分类下的账目笔数（不限日期），用于 PRD §10“不能删除”提示。 */
export async function countCategoryEntries(client: ApiClient, categoryId: string, signal?: AbortSignal) {
  const page = await client.get<LedgerPage>(
    `/ledger/entries?categoryId=${encodeURIComponent(categoryId)}&limit=1`, { signal });
  return page.totalCount;
}

export function getOverview(
  client: ApiClient,
  input: { period: 'month' | 'year'; start: string },
  signal?: AbortSignal,
) {
  const year = input.start.slice(0, 4);
  const month = input.period === 'month' ? input.start.slice(5, 7) : undefined;
  return client.get<Overview>(`/statistics/overview${query({
    period: input.period,
    year,
    month,
  })}`, { signal });
}

export function getCategoryShare(
  client: ApiClient,
  input: { period: 'month' | 'year'; start: string; direction: Direction },
  signal?: AbortSignal,
) {
  const year = input.start.slice(0, 4);
  const month = input.period === 'month' ? input.start.slice(5, 7) : undefined;
  return client.get<CategoryShare>(`/statistics/categories${query({
    period: input.period,
    year,
    month,
    direction: input.direction,
  })}`, { signal });
}

export type FilteredCategoryShare = Pick<CategoryShare, 'total' | 'categories'>;

export async function getFilteredCategoryShare(
  client: ApiClient,
  filters: Omit<ListQuery, 'limit' | 'cursor'>,
  signal?: AbortSignal,
): Promise<FilteredCategoryShare> {
  const { from, to, direction, categoryId } = filters;
  const groups = new Map<string | null, { name: string | null; cents: bigint }>();
  let total = 0n;
  const add = (id: string | null, name: string | null, amount: string) => {
    const cents = BigInt(amount.replace('.', ''));
    const previous = groups.get(id);
    groups.set(id, { name, cents: (previous?.cents ?? 0n) + cents });
    total += cents;
  };

  if (from === monthStart(from) && to === monthEndExclusive(from)) {
    const directions: Direction[] = direction ? [direction] : ['expense', 'income'];
    const shares = await Promise.all(directions.map(value =>
      getCategoryShare(client, { period: 'month', start: from, direction: value }, signal),
    ));
    for (const share of shares) {
      for (const item of share.categories) {
        if (categoryId === undefined || item.categoryId === categoryId) {
          add(item.categoryId, item.name, item.amount);
        }
      }
    }
  } else if (categoryId !== undefined) {
    const { totalCount, totals } = await listEntries(client, { ...filters, limit: 1 }, signal);
    if (totalCount > 0) {
      add(categoryId, null, totals.expense);
      add(categoryId, null, totals.income);
    }
  } else {
    // 分类统计接口按整月汇总，其他日期区间沿用明细查询的筛选条件和分页。
    let cursor: string | undefined;
    do {
      if (signal?.aborted) throw new Error('Category share request aborted');
      const page = await listEntries(client, { ...filters, cursor, limit: 100 }, signal);
      for (const item of page.items) add(item.categoryId, null, item.amount);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  const yuan = (cents: bigint) => `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
  const categories = [...groups].sort(([id, a], [otherId, b]) => {
    if (a.cents !== b.cents) return a.cents > b.cents ? -1 : 1;
    if (id === null) return 1;
    if (otherId === null) return -1;
    return id.localeCompare(otherId);
  }).map(([id, group]) => ({
    categoryId: id,
    name: group.name,
    amount: yuan(group.cents),
    shareBps: Number((group.cents * 10_000n) / total),
  }));
  return { total: yuan(total), categories };
}

export function getCalendar(
  client: ApiClient,
  input: { month: string; from?: string; to?: string; direction?: Direction },
  signal?: AbortSignal,
) {
  return client.get<CalendarResult>(`/ledger/calendar${query({
    month: input.month,
    from: input.from,
    to: input.to,
    direction: input.direction,
  })}`, { signal });
}

export function getBudget(
  client: ApiClient,
  input: { period: 'month' | 'week'; start: string },
  signal?: AbortSignal,
) {
  return client.get<Budget>(`/budgets${query({ period: input.period, start: input.start })}`, { signal });
}

export function createEntry(
  client: ApiClient,
  body: CreateEntryBody,
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return client.post<LedgerEntry>('/ledger/entries', body, {
    signal,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export function updateEntry(
  client: ApiClient,
  id: string,
  body: {
    version: number;
    amount?: string;
    categoryId?: string | null;
    merchant?: string | null;
    note?: string | null;
    occurredOn?: string;
    scene?: Scene | null;
  },
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return client.patch<LedgerEntry>(`/ledger/entries/${encodeURIComponent(id)}`, body, {
    signal,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export function deleteEntry(
  client: ApiClient,
  id: string,
  version: number,
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return client.delete<{ id: string; deleted: true }>(`/ledger/entries/${encodeURIComponent(id)}`, {
    signal,
    headers: {
      'Idempotency-Key': idempotencyKey,
      'X-Ledger-Version': String(version),
    },
  });
}
