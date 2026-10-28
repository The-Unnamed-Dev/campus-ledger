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

function textResponse(status: number, body: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error('not json');
    },
    text: async () => body,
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

test('成功响应解包统一结构中的 data', async () => {
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse(200, { data: { id: 1 } }));
  const client = makeClient(fetchMock);
  await expect(client.get('/things/1')).resolves.toEqual({ id: 1 });
  expect(fetchMock).toHaveBeenCalledWith(
    'https://api.example.com/things/1',
    expect.objectContaining({ method: 'GET' }),
  );
});

test('204 空响应返回 undefined 且不解析 JSON', async () => {
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 204,
    json: async () => {
      throw new Error('204 不应有响应体');
    },
    text: async () => '',
  });
  const client = makeClient(fetchMock);
  await expect(client.delete('/things/1')).resolves.toBeUndefined();
});

test('业务错误按统一结构抛出 ApiError', async () => {
  const fetchMock = jest.fn().mockResolvedValue(
    jsonResponse(400, {
      error: { code: 'VALIDATION_ERROR', message: '字段非法', details: { field: 'amount' } },
    }),
  );
  const client = makeClient(fetchMock);
  const error = await client.post<never>('/things', { amount: -1 }).catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('VALIDATION_ERROR');
  expect(error.status).toBe(400);
  expect(error.details).toEqual({ field: 'amount' });
});

test('非 JSON 错误响应转为统一错误并保留状态码', async () => {
  const fetchMock = jest.fn().mockResolvedValue(textResponse(502, '<html>Bad Gateway</html>'));
  const client = makeClient(fetchMock);
  const error = await client.get<never>('/things').catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toBe(502);
  expect(error.message).toContain('Bad Gateway');
});

test('网络失败归为 NETWORK_ERROR', async () => {
  const fetchMock = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
  const client = makeClient(fetchMock);
  const error = await client.get<never>('/things').catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('NETWORK_ERROR');
});

test('超时触发 TIMEOUT 且 fetch 收到 abort 信号', async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn(
    (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  );
  const client = makeClient(fetchMock as unknown as FetchMock, { timeoutMs: 50 });
  const pending = client.get<never>('/slow');
  jest.advanceTimersByTime(60);
  const error = await pending.catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('TIMEOUT');
});

test('调用方主动取消归为 ABORTED', async () => {
  const fetchMock = jest.fn(
    (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  );
  const client = makeClient(fetchMock as unknown as FetchMock);
  const controller = new AbortController();
  const pending = client.get<never>('/slow', { signal: controller.signal });
  controller.abort();
  const error = await pending.catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('ABORTED');
});

test('非幂等写请求失败时不发生隐式重试', async () => {
  const fetchMock = jest.fn().mockRejectedValue(new TypeError('Network request failed'));
  const client = makeClient(fetchMock);
  await expect(client.post('/things', { amount: 1 })).rejects.toBeInstanceOf(ApiError);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
