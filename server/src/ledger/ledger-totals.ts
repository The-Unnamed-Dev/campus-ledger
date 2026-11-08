import { Prisma } from '../generated/prisma/client.js';
import { formatMinorAmount } from './money.js';

export interface LedgerMinorSums {
  incomeMinor: string;
  expenseMinor: string;
}

// MySQL SUM over BIGINT returns a decimal. Cast to text before the driver can round it.
export const ledgerSumColumns = Prisma.sql`
  CAST(COALESCE(SUM(CASE WHEN direction = 'income' THEN amount_minor ELSE 0 END), 0) AS CHAR) AS incomeMinor,
  CAST(COALESCE(SUM(CASE WHEN direction = 'expense' THEN amount_minor ELSE 0 END), 0) AS CHAR) AS expenseMinor`;

export function formatLedgerTotals(income: bigint, expense: bigint) {
  return { income: formatMinorAmount(income), expense: formatMinorAmount(expense), balance: formatMinorAmount(income - expense) };
}
