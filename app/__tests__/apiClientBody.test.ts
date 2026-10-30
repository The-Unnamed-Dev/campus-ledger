import { ApiClient, ApiError } from '../src/api/client';

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const cyclic: Record<string, unknown> = { token: 'body-test-secret' };
cyclic.self = cyclic;

test.each([
  ['循环引用', cyclic],
  ['BigInt', { amount: BigInt(1) }],
  [
    'toJSON 抛错',
    {
      toJSON() {
        throw new Error('body-test-secret');
      },
    },
  ],
  ['函数', () => 'body-test-secret'],
  ['Symbol', Symbol('body-test-secret')],
])('%s 请求体在发送前返回脱敏错误并清理资源', async (_name, body) => {
  jest.useFakeTimers();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = jest.fn();
  const controller = new AbortController();
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    tokenProvider: () => 'provider-test-secret',
    fetchImpl: fetchMock,
  });

  const error = await client
    .post<never>('/records', body, { signal: controller.signal })
    .catch((result: ApiError) => result);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({
    code: 'INVALID_REQUEST_BODY',
    message: '请求体无法序列化为 JSON',
    status: undefined,
    details: undefined,
  });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(jest.getTimerCount()).toBe(0);
  const output = JSON.stringify({
    error,
    message: error.message,
    stack: error.stack,
    logs: [log.mock.calls, warn.mock.calls, errorLog.mock.calls],
  });
  expect(output).not.toContain('body-test-secret');
  expect(output).not.toContain('provider-test-secret');
});

test.each([null, false, 0, '', [], { amount: 1 }])(
  '合法 JSON %p 正常发送一次',
  async body => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204 });
    const client = new ApiClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: fetchMock,
    });
    await expect(client.post('/records', body)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify(body));
    expect(
      new Headers(fetchMock.mock.calls[0][1].headers).get('content-type'),
    ).toBe('application/json');
  },
);

test('toJSON 内同步取消时不发送写请求', async () => {
  const controller = new AbortController();
  const fetchMock = jest.fn();
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: fetchMock,
  });
  await expect(
    client.post(
      '/records',
      {
        toJSON() {
          controller.abort();
          return { amount: 1 };
        },
      },
      { signal: controller.signal },
    ),
  ).rejects.toMatchObject({ code: 'ABORTED' });
  expect(fetchMock).not.toHaveBeenCalled();
});

test('fetch 拒绝仍为 NETWORK_ERROR，底层异常不回显请求信息', async () => {
  const fetchMock = jest
    .fn()
    .mockRejectedValue(new TypeError('body-test-secret provider-test-secret'));
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: fetchMock,
  });
  const error = await client
    .post<never>('/records', { amount: 1 })
    .catch((result: ApiError) => result);
  expect(error).toMatchObject({ code: 'NETWORK_ERROR', details: undefined });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.stringify({ error, message: error.message })).not.toContain(
    'test-secret',
  );
});
