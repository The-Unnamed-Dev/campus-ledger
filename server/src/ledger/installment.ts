import { daysInMonth } from './business-date.js';
import { normalizeCreateEntry, parseCreateEntry, type NormalizedCreateEntry } from './create-entry.dto.js';
import { LedgerProblem } from './ledger-problem.js';
import type { LedgerEntryResult } from './ledger-store.js';

export const INSTALLMENT_OPERATION = 'create_ledger_installment';
export const INSTALLMENT_ALGORITHM_VERSION = 2;
export const INSTALLMENT_FIELDS = new Set(['totalAmount', 'periodCount', 'firstOccurredOn', 'categoryId', 'note']);

export interface InstallmentPeriod {
  batchId: string;
  periodIndex: number;
  periodCount: number;
}

export interface InstallmentResult {
  batchId: string;
  totalAmount: string;
  periodCount: number;
  entries: Array<LedgerEntryResult & { installment: InstallmentPeriod }>;
}

export interface InstallmentPlan {
  algorithmVersion: 1 | 2;
  original: NormalizedCreateEntry;
  periods: NormalizedCreateEntry[];
}

export function planInstallment(body: unknown): InstallmentPlan {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).some(key => !INSTALLMENT_FIELDS.has(key))) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  const input = body as Record<string, unknown>;
  const count = input['periodCount'];
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 2 || count > 36) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  if (input['firstOccurredOn'] == null) throw new LedgerProblem('INVALID_BUSINESS_DATE');
  const original = normalizeCreateEntry(parseCreateEntry({
    amount: input['totalAmount'], direction: 'expense', occurredOn: input['firstOccurredOn'],
    categoryId: input['categoryId'], note: input['note'],
  }));
  return scheduleInstallment(original, count, INSTALLMENT_ALGORITHM_VERSION);
}

export function legacyInstallmentPlan(plan: InstallmentPlan): InstallmentPlan {
  return scheduleInstallment(plan.original, plan.periods.length, 1);
}

function scheduleInstallment(
  original: NormalizedCreateEntry, count: number, algorithmVersion: InstallmentPlan['algorithmVersion'],
): InstallmentPlan {
  const base = original.amountMinor / BigInt(count);
  if (base === 0n) throw new LedgerProblem('INVALID_AMOUNT');
  const remainder = original.amountMinor % BigInt(count);
  const year = Number(original.occurredOn.slice(0, 4));
  const month = Number(original.occurredOn.slice(5, 7));
  const day = Number(original.occurredOn.slice(8));
  const firstMonth = year * 12 + month - 1;
  if (firstMonth + count - 1 >= 10_000 * 12) throw new LedgerProblem('INVALID_BUSINESS_DATE');

  const periods = Array.from({ length: count }, (_, index) => {
    const targetMonth = firstMonth + index;
    const y = Math.floor(targetMonth / 12);
    const m = targetMonth % 12 + 1;
    const d = index === 0 ? day : algorithmVersion === 1 ? Math.min(day, daysInMonth(y, m)) : 1;
    return { ...original, amountMinor: base + (index === 0 ? remainder : 0n),
      occurredOn: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
  });
  return { algorithmVersion, original, periods };
}
