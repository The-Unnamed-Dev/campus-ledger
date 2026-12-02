import { budgetRemaining, dailyBudgetCents, formatYuan, type BudgetView } from '../budgets/budget';
import { monthEndExclusive } from '../screens/ledger/ledgerFormat';
import type { LedgerPage } from '../screens/ledger/ledgerApi';
import { parseCents } from '../screens/ledger/trendSeries';
import type { Built } from './campus';
import { FAMILY_ART } from './campusLayout';

export type TodaySummary = { count: number; expense: string };

export const seasonBudgetAdvice =
  '赛季结算上线后，设有月预算且月末实际支出未超预算，建筑折算青禾币 ×1.2。';

export function todaySummary(page: LedgerPage): TodaySummary | undefined {
  const expense = page.totals?.expense;
  if (Number.isSafeInteger(page.totalCount) && page.totalCount >= 0 &&
    typeof expense === 'string' && /^\d+\.\d{2}$/.test(expense)) {
    return { count: page.totalCount, expense };
  }
}

export function todayAdvice(summary?: TodaySummary): string | undefined {
  if (!summary) return;
  return summary.count
    ? `今天记了 ${summary.count} 笔，支出 ${formatYuan(summary.expense)}`
    : '今天还没有记账，记一笔吧。';
}

export function budgetAdvice(view?: BudgetView): string | undefined {
  if (view?.period !== 'month') return;
  if (!view.budget) return '还没设月预算，可以到设置里添加。';
  const remaining = budgetRemaining(view.progress);
  if (remaining === null) return;
  const days = (Date.parse(monthEndExclusive(view.start)) - Date.parse(view.start)) / 86400000;
  const average = dailyBudgetCents(parseCents(view.budget.amount), days);
  const balance = remaining.startsWith('-')
    ? `月预算超出 ${formatYuan(remaining.slice(1))}`
    : `月预算剩余 ${formatYuan(remaining)}`;
  return average === null ? balance : `${balance} · 日均 ${formatYuan((average / 100).toFixed(2))}`;
}

export function buildAdvice({ building, entry }: Built): string {
  const direction = entry.direction === 'income' ? '收入' : '支出';
  return `这笔${entry.categoryName ?? ''}${direction}盖起了${FAMILY_ART[building.family].name}。`;
}
