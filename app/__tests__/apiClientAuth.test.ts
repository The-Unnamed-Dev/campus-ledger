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
  jest.restoreAllMocks();
});

test('有令牌时携带 Authorization，无令牌时不携带', async () => {
  let token: string | null = 'secret-token';
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, { tokenProvider: () => token });

  await client.get('/me');
  expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer secret-token');

  token = null;
  await client.get('/me');
  expect(fetchMock.mock.calls[1][1].headers.Authorization).toBeUndefined();
});

test('支持异步 tokenProvider', async () => {
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, { tokenProvider: async () => 'async-token' });
  await client.get('/me');
  expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer async-token');
});

test('令牌不会出现在任何日志输出中', async () => {
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse(200, { data: null }));
  const client = makeClient(fetchMock, { tokenProvider: () => 'super-secret-token' });
  await client.get('/me');
  const allLogs = [logSpy, warnSpy, errorSpy].map((s) => s.mock.calls.flat().join(' ')).join(' ');
  expect(allLogs).not.toContain('super-secret-token');
});

test('401 触发预留回调且不自动登出/刷新', async () => {
  const onUnauthorized = jest.fn();
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: '未登录' } }));
  const client = makeClient(fetchMock, { onUnauthorized });
  const error = await client.get<never>('/me').catch((e: ApiError) => e);
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
  expect(error.status).toBe(401);
});

test('请求体以 JSON 序列化并设置 Content-Type', async () => {
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse(201, { data: { id: 7 } }));
  const client = makeClient(fetchMock);
  await client.post('/things', { amount: 1 });
  const init = fetchMock.mock.calls[0][1];
  expect(init.headers['Content-Type']).toBe('application/json');
  expect(init.body).toBe(JSON.stringify({ amount: 1 }));
});
