import type { ApiClient } from '../src/api/client';
import {
  buildReminderPreferencesPayload, evaluateBudgetAlerts, type ReminderPreferences,
} from '../src/reminders/reminderApi';

test('预算检查使用无请求体的 POST，服务端据会话判断账号', async () => {
  const post = jest.fn(async () => ({ evaluated: true }));
  const signal = new AbortController().signal;
  await evaluateBudgetAlerts({ post } as unknown as ApiClient, signal);
  expect(post).toHaveBeenCalledWith('/reminders/budget-alerts/evaluate', undefined, { signal });
});

const base: ReminderPreferences = {
  dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true,
  plannedExpenseEnabled: false, customBudgetPercent: null, version: 1,
};

test('旧后端不支持提前量时，保存请求体省略 subscriptionLeadDays', () => {
  const payload = buildReminderPreferencesPayload(base, 80, 3, false);
  expect(payload.subscriptionLeadDays).toBeUndefined();
  expect('subscriptionLeadDays' in payload).toBe(false);
  expect(payload.customBudgetPercent).toBe(80);
});

test('新后端支持提前量时，保存请求体带上 subscriptionLeadDays', () => {
  const payload = buildReminderPreferencesPayload(base, 80, 7, true);
  expect(payload.subscriptionLeadDays).toBe(7);
});
