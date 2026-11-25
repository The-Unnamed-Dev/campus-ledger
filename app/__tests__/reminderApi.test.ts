import type { ApiClient } from '../src/api/client';
import { evaluateBudgetAlerts } from '../src/reminders/reminderApi';

test('预算检查使用无请求体的 POST，服务端据会话判断账号', async () => {
  const post = jest.fn(async () => ({ evaluated: true }));
  const signal = new AbortController().signal;
  await evaluateBudgetAlerts({ post } as unknown as ApiClient, signal);
  expect(post).toHaveBeenCalledWith('/reminders/budget-alerts/evaluate', undefined, { signal });
});
