import { ApiClient, ApiError } from '../src/api/client';

type FetchMock = jest.Mock;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeClient(fetchMock: FetchMock, extra = {}) {
  return new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: fetchMock as unknown as typeof fetch,
    ...extra,
  });
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('tokenProvider 持续等待时超时，稍后返回也不发送写请求', async () => {
  jest.useFakeTimers();
  let resolveToken!: (token: string) => void;
  const tokenProvider = () =>
    new Promise<string>(resolve => {
      resolveToken = resolve;
    });
  const fetchMock = jest.fn();
  const controller = new AbortController();
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
  const client = makeClient(fetchMock, { tokenProvider, timeoutMs: 50 });
  const result = client
    .post('/records', { amount: 1 }, { signal: controller.signal })
    .catch((error: ApiError) => error);
  await jest.advanceTimersByTimeAsync(51);
  expect(await result).toMatchObject({ code: 'TIMEOUT' });
  resolveToken('late-token');
  await jest.advanceTimersByTimeAsync(1);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(jest.getTimerCount()).toBe(0);
});

test('等待 tokenProvider 时取消，不等待 provider 且不发送写请求', async () => {
  jest.useFakeTimers();
  let resolveToken!: (token: string) => void;
  const tokenProvider = () =>
    new Promise<string>(resolve => {
      resolveToken = resolve;
    });
  const fetchMock = jest.fn();
  const controller = new AbortController();
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
  const client = makeClient(fetchMock, { tokenProvider });
  const result = client
    .post('/records', {}, { signal: controller.signal })
    .catch((error: ApiError) => error);
  await jest.advanceTimersByTimeAsync(1);
  controller.abort();
  expect(await result).toMatchObject({ code: 'ABORTED' });
  resolveToken('late-token');
  await jest.advanceTimersByTimeAsync(1);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['throw', 'reject'])(
  'tokenProvider %s 转为统一错误并清理资源',
  async mode => {
    jest.useFakeTimers();
    const tokenProvider = () => {
      const error = new Error('provider secret-token');
      if (mode === 'throw') {
        throw error;
      }
      return Promise.reject(error);
    };
    const fetchMock = jest.fn();
    const controller = new AbortController();
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
    const client = makeClient(fetchMock, { tokenProvider });
    await expect(
      client.get('/me', { signal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      code: 'TOKEN_PROVIDER_ERROR',
      details: undefined,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
  },
);

test.each(['throw', 'reject'])(
  '401 回调 %s 不覆盖原始鉴权错误，附带回调失败标识',
  async mode => {
    const onUnauthorized = jest.fn(() => {
      const error = new Error('callback failed');
      if (mode === 'throw') {
        throw error;
      }
      return Promise.reject(error);
    });
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse(401, {
        error: {
          code: 'UNAUTHORIZED',
          message: '未登录',
          details: { reason: 'expired' },
        },
      }),
    );
    const client = makeClient(fetchMock, { onUnauthorized });
    await expect(client.get('/me')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: '未登录',
      details: { reason: 'expired' },
      unauthorizedCallbackError: { code: 'UNAUTHORIZED_CALLBACK_ERROR' },
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

test('有令牌时携带 Authorization，无令牌时不携带', async () => {
  let token: string | null = 'secret-token';
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, { tokenProvider: () => token });

  await client.get('/me');
  expect(
    new Headers(fetchMock.mock.calls[0][1].headers).get('Authorization'),
  ).toBe('Bearer secret-token');

  token = null;
  await client.get('/me');
  expect(
    new Headers(fetchMock.mock.calls[1][1].headers).has('Authorization'),
  ).toBe(false);
});

test('支持异步 tokenProvider', async () => {
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, {
    tokenProvider: async () => 'async-token',
  });
  await client.get('/me');
  expect(
    new Headers(fetchMock.mock.calls[0][1].headers).get('Authorization'),
  ).toBe('Bearer async-token');
});

test('令牌不会出现在任何日志输出中', async () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, {
    tokenProvider: () => 'super-secret-token',
  });
  await client.get('/me');
  const allLogs = [logSpy, warnSpy, errorSpy]
    .map(s => s.mock.calls.flat().join(' '))
    .join(' ');
  expect(allLogs).not.toContain('super-secret-token');
});

test('401 触发预留回调且不自动登出/刷新', async () => {
  const onUnauthorized = jest.fn();
  const fetchMock = jest
    .fn()
    .mockResolvedValue(
      jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: '未登录' } }),
    );
  const client = makeClient(fetchMock, { onUnauthorized });
  const error = await client.get<never>('/me').catch((e: ApiError) => e);
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
  expect(error.status).toBe(401);
});

test('请求体以 JSON 序列化并设置 Content-Type', async () => {
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(201, { data: { id: 7 } }));
  const client = makeClient(fetchMock);
  await client.post('/things', { amount: 1 });
  const init = fetchMock.mock.calls[0][1];
  expect(new Headers(init.headers).get('Content-Type')).toBe(
    'application/json',
  );
  expect(init.body).toBe(JSON.stringify({ amount: 1 }));
});
