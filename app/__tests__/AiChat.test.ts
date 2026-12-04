import { ApiError } from '../src/api/client';
import { AiStream, type AiConsent, type AiScope } from '../src/ai/aiApi';
import { ChatSession, questionRange, resultMessage } from '../src/ai/chatSession';

const first = 'a'.repeat(64);
const next = 'b'.repeat(64);
const conversation = 'c'.repeat(32);
const operationId = 'd'.repeat(32);
const question = '这个月花了多少？';
const consent: AiConsent = {
  granted: true, revision: first, currentYear: 2026,
  foreground: { revision: first, active: false, additionalYears: [] },
};
const started = { ...consent, foreground: { ...consent.foreground, revision: next, active: true } };
const response = { operationId, status: 'succeeded', reason: null, question,
  answer: { text: '从账单看，本月支出 3607.92 元。', basis: { month: '2026-11', years: [2026], dateRange: null } },
  points: { charged: '21' } };
const frame = (event: string, data: unknown) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function harness() {
  const get = jest.fn(async (path: string): Promise<unknown> => {
    if (path === '/ai/consent') return consent;
    return response;
  });
  const put = jest.fn(async (path: string): Promise<unknown> => {
    if (path === '/ai/conversations/current') return { id: conversation, createdAt: '2026-11-28T05:00:00Z' };
    if (path === '/ai/consent') return { ...consent, granted: false };
    return started;
  });
  const push = jest.fn(async (_path: string, _body: unknown, _read: (text: string) => void) => {});
  const scopeController = new AbortController();
  const scope = {
    client: { get, put, putEventStream: push },
    signal: scopeController.signal,
    current: () => !scopeController.signal.aborted,
  } as unknown as AiScope;
  const chat = new ChatSession(() => scope, () => operationId);
  return { chat, get, put, push, scopeController };
}

test('parses split SSE frames and keeps the real settled points', () => {
  const append = jest.fn();
  const parser = new AiStream(operationId, append);
  const events = frame('delta', { text: '青🌾' }) + frame('delta', { text: '禾' }) + frame('result', response);
  for (let index = 0; index < events.length; index++) parser.append(events[index]);
  expect(append.mock.calls).toEqual([['青🌾'], ['禾']]);
  expect(parser.result?.points?.charged).toBe('21');
  expect(parser.result?.answer?.text).toBe(response.answer.text);
});

test('rejects a terminal result for a different operation', () => {
  const parser = new AiStream(operationId, jest.fn());
  expect(() => parser.append(frame('result', { ...response, operationId: 'e'.repeat(32) }))).toThrow(ApiError);
});

test('updates the draft before terminal settlement, then verifies dropped responses with the original key', async () => {
  const { chat, get, push } = harness();
  const completion = defer<void>();
  push.mockImplementation(async (_path, _body, append) => {
    append(frame('delta', { text: '正核对你的账单' }));
    await completion.promise;
    throw new ApiError('NETWORK_ERROR', 'offline');
  });
  await chat.enter();
  await chat.send({ question });
  expect(chat.snapshot().live?.text).toBe('正核对你的账单');
  expect(chat.snapshot().completed).toHaveLength(0);
  completion.resolve();
  await tick();
  expect(get).toHaveBeenLastCalledWith(`/ai/conversations/${conversation}/operations/${operationId}`, expect.anything());
  expect(push).toHaveBeenCalledTimes(1);
  expect(chat.snapshot().completed[0].points?.charged).toBe('21');
  chat.dispose();
});

test('allows a user to replay the same key and payload only after the original operation is missing', async () => {
  const { chat, get, push } = harness();
  get.mockImplementation(async path => {
    if (path === '/ai/consent') return consent;
    throw new ApiError('NOT_FOUND', 'not found', 404);
  });
  await chat.enter();
  await chat.send({ question });
  await tick();
  expect(chat.snapshot().live?.phase).toBe('replay');
  expect(push).toHaveBeenCalledTimes(1);
  chat.replay();
  expect(push.mock.calls[0].slice(0, 2)).toEqual(push.mock.calls[1].slice(0, 2));
  chat.dispose();
});

test('discards partial and late replies when consent is withdrawn or the login changes', async () => {
  const { chat, push, scopeController } = harness();
  const completion = defer<void>();
  push.mockImplementation(async (_path, _body, append) => {
    append(frame('delta', { text: '生成中' }));
    await completion.promise;
    append(frame('result', response));
  });
  await chat.enter();
  await chat.send({ question });
  expect(chat.snapshot().live?.text).toBe('生成中');
  await chat.changeConsent(false);
  scopeController.abort();
  completion.resolve();
  await tick();
  expect(chat.snapshot().consent?.granted).toBe(false);
  expect(chat.snapshot().live).toBeUndefined();
  expect(chat.snapshot().completed).toHaveLength(0);
});

test('closes the known scope and any late start that wins a background race', async () => {
  const { chat, put } = harness();
  const deferred = defer<AiConsent>();
  put.mockImplementation(async path => path === '/ai/foreground' ? deferred.promise : consent);
  const load = chat.enter();
  await tick();
  chat.background();
  expect(put).toHaveBeenCalledWith('/ai/foreground/end', { revision: first }, expect.anything());
  deferred.resolve(started);
  await load;
  expect(put).toHaveBeenCalledWith('/ai/foreground/end', { revision: next }, expect.anything());
  expect(put.mock.calls.map(call => call[0])).not.toContain('/ai/conversations/current');
  expect(chat.snapshot().ready).toBe(false);
});

test('selects dates needed by a cross-year question and leaves ordinary questions on the server default', () => {
  expect(questionRange('和上个月比呢？', 2026, '2026-01-09')).toEqual({ startOn: '2025-12-01', endOn: '2026-01-31' });
  expect(questionRange('2025 年的支出', 2026, '2026-11-28')).toEqual({ startOn: '2025-01-01', endOn: '2025-12-31' });
  expect(questionRange('2024年2月的支出', 2026, '2026-11-28')).toEqual({ startOn: '2024-02-01', endOn: '2024-02-29' });
  expect(questionRange('和去年比呢？', 2026, '2026-11-28')).toEqual({ startOn: '2025-01-01', endOn: '2026-12-31' });
  expect(questionRange('这次买电脑花了 2025 元', 2026, '2026-11-28')).toBeUndefined();
  expect(questionRange(question, 2026, '2026-11-28')).toBeUndefined();
});

test('distinguishes capped cost, timeout, unavailable and settled but incomplete answers', () => {
  const failed = { ...response, status: 'failed' as const };
  expect(resultMessage({ ...failed, reason: 'budget_limit' })).toContain('今日费用上限');
  expect(resultMessage({ ...failed, reason: 'deadline' })).toContain('超时');
  expect(resultMessage({ ...failed, reason: 'points_insufficient' })).toContain('积分不足');
  expect(resultMessage({ ...failed, reason: 'unavailable' })).toContain('暂时无法回答');
  expect(resultMessage({ ...failed, reason: 'output_limit' })).toBe('回答未完成。');
});
