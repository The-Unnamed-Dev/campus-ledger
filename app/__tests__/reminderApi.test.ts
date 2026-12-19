import type { ApiClient } from '../src/api/client';
import {
  buildReminderPreferencesPayload, deferReminders, evaluateBudgetAlerts, MAX_DEFERRAL_ITEMS,
  type ReminderPreferences,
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

test('推迟提醒提交业务日与去重后的事件 ID 列表', async () => {
  const put = jest.fn(async () => ({ businessDay: '2026-12-19' }));
  const signal = new AbortController().signal;
  const onBatchSynced = jest.fn();
  await deferReminders(
    { put } as unknown as ApiClient,
    'planned_expense',
    '2026-12-19',
    ['id-a', '', 'id-b', 'id-a'],
    signal,
    onBatchSynced,
  );
  expect(put).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: '2026-12-19', ids: ['id-a', 'id-b'] },
    { signal },
  );
  expect(onBatchSynced).toHaveBeenCalledWith(['id-a', 'id-b']);
});

test('推迟提醒传入空 ID 列表时不发送请求，避免误触发整组推迟', async () => {
  const put = jest.fn();
  await deferReminders({ put } as unknown as ApiClient, 'subscription', '2026-12-19', [], new AbortController().signal);
  expect(put).not.toHaveBeenCalled();
});

test('推迟提醒超过 500 条时分批提交并按批回调已成功 ID', async () => {
  const ids = Array.from({ length: MAX_DEFERRAL_ITEMS + 1 }, (_, index) =>
    index.toString(16).padStart(32, '0'));
  const put = jest.fn()
    .mockResolvedValueOnce({ businessDay: '2026-12-19' })
    .mockRejectedValueOnce(new Error('offline'));
  const synced: string[][] = [];
  const signal = new AbortController().signal;
  await expect(
    deferReminders({ put } as unknown as ApiClient, 'subscription', '2026-12-19', ids, signal, (batch) => {
      synced.push(batch);
    }),
  ).rejects.toThrow('offline');
  expect(put.mock.calls.map((call) => call[1].ids.length)).toEqual([500, 1]);
  expect(synced).toEqual([ids.slice(0, 500)]);
});
