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

test('旧后端不支持订阅提前量时，保存请求体省略 subscriptionLeadDays', () => {
  const payload = buildReminderPreferencesPayload(base, {
    customBudgetPercent: 80, plannedExpenseLeadDays: 5,
  });
  expect(payload.subscriptionLeadDays).toBeUndefined();
  expect('subscriptionLeadDays' in payload).toBe(false);
  expect(payload.customBudgetPercent).toBe(80);
  expect(payload.plannedExpenseLeadDays).toBe(5);
});

test('新后端支持订阅提前量时，保存请求体带上 subscriptionLeadDays', () => {
  const payload = buildReminderPreferencesPayload(base, {
    customBudgetPercent: 80, subscriptionLeadDays: 7, plannedExpenseLeadDays: 5,
  });
  expect(payload.subscriptionLeadDays).toBe(7);
});

test('旧后端不支持计划支出提前量时，保存请求体省略 plannedExpenseLeadDays', () => {
  const payload = buildReminderPreferencesPayload(base, {
    customBudgetPercent: null, subscriptionLeadDays: 3,
  });
  expect('plannedExpenseLeadDays' in payload).toBe(false);
  expect(payload.subscriptionLeadDays).toBe(3);
});

test('计划支出提前量留空时省略字段，服务端保留当前值', () => {
  // 该列带数据库默认 3 且非空，留空不能写 null，只能省略。
  const payload = buildReminderPreferencesPayload(base, {
    customBudgetPercent: null, subscriptionLeadDays: 3,
  });
  expect('plannedExpenseLeadDays' in payload).toBe(false);
});
