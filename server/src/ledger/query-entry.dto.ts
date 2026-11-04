import { LedgerProblem } from './ledger-problem.js';
import { parseBusinessDate } from './business-date.js';
import { LedgerValueError } from './ledger-value.error.js';
import type { LedgerDirection } from './create-entry.dto.js';

export interface LedgerQuery {
  readonly from?: string;
  readonly to?: string;
  readonly direction?: LedgerDirection;
  /** undefined: all categories; null: uncategorized. */
  readonly categoryId?: string | null;
  readonly limit: number;
  readonly cursor?: string;
}

const FIELDS = new Set(['from', 'to', 'direction', 'categoryId', 'limit', 'cursor']);
export const ledgerEntryId = (value: string): string => {
  if (!/^[a-f0-9]{32}$/.test(value)) throw new LedgerProblem('INVALID_REQUEST');
  return value;
};

/** Read original query members: repeated/prototype names must not disappear in a query parser. */
export function parseLedgerQuery(url: string, detail = false): LedgerQuery {
  const values = new Map<string, string>();
  const search = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
  for (const [name, value] of search) {
    if (detail || !FIELDS.has(name) || values.has(name) || value === '') throw new LedgerProblem('INVALID_REQUEST');
    values.set(name, value);
  }
  let from: string | undefined, to: string | undefined;
  try {
    if (values.has('from')) from = parseBusinessDate(values.get('from'));
    if (values.has('to')) to = parseBusinessDate(values.get('to'));
  } catch (error) {
    if (error instanceof LedgerValueError) throw new LedgerProblem(error.code);
    throw error;
  }
  if (from !== undefined && to !== undefined && from >= to) throw new LedgerProblem('INVALID_BUSINESS_DATE');
  const direction = values.get('direction');
  if (direction !== undefined && direction !== 'income' && direction !== 'expense') throw new LedgerProblem('INVALID_DIRECTION');
  const category = values.get('categoryId');
  const categoryId = category === undefined ? undefined : category === 'uncategorized' ? null : ledgerEntryId(category);
  const size = values.get('limit') ?? '20';
  if (!/^(?:[1-9][0-9]?|100)$/.test(size)) throw new LedgerProblem('INVALID_REQUEST');
  const cursor = values.get('cursor');
  if (cursor !== undefined && (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(cursor))) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  return { from, to, direction, categoryId, limit: Number(size), cursor };
}
