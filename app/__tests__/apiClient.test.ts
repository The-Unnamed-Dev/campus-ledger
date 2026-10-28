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
  const fetchMock = jest
    .fn()
    .mockResolvedValue(jsonResponse(200, { data: { id: 1 } }));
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
      error: {
        code: 'VALIDATION_ERROR',
        message: '字段非法',
        details: { field: 'amount' },
      },
    }),
  );
  const client = makeClient(fetchMock);
  const error = await client
    .post<never>('/things', { amount: -1 })
    .catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('VALIDATION_ERROR');
  expect(error.status).toBe(400);
  expect(error.details).toEqual({ field: 'amount' });
});

test('非 JSON 错误响应转为统一错误并保留状态码', async () => {
  const fetchMock = jest
    .fn()
    .mockResolvedValue(textResponse(502, '<html>Bad Gateway</html>'));
  const client = makeClient(fetchMock);
  const error = await client.get<never>('/things').catch((e: ApiError) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toBe(502);
  expect(error.message).toContain('Bad Gateway');
});

test('网络失败归为 NETWORK_ERROR', async () => {
  const fetchMock = jest
    .fn()
    .mockRejectedValue(new TypeError('Network request failed'));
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
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('Aborted')),
        );
      }),
  );
  const client = makeClient(fetchMock as unknown as FetchMock, {
    timeoutMs: 50,
  });
  const pending = client.get<never>('/slow').catch((e: ApiError) => e);
  await jest.advanceTimersByTimeAsync(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60);
  const error = await pending;
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('TIMEOUT');
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});

test('调用方主动取消归为 ABORTED', async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn(
    (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('Aborted')),
        );
      }),
  );
  const client = makeClient(fetchMock as unknown as FetchMock);
  const controller = new AbortController();
  const pending = client
    .get<never>('/slow', { signal: controller.signal })
    .catch((e: ApiError) => e);
  await jest.advanceTimersByTimeAsync(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  controller.abort();
  const error = await pending;
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('ABORTED');
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});

test('非幂等写请求失败时不发生隐式重试', async () => {
  const fetchMock = jest
    .fn()
    .mockRejectedValue(new TypeError('Network request failed'));
  const client = makeClient(fetchMock);
  await expect(client.post('/things', { amount: 1 })).rejects.toBeInstanceOf(
    ApiError,
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('调用前已取消的写请求返回 ABORTED，不获取令牌也不发送', async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn();
  const tokenProvider = jest.fn();
  const controller = new AbortController();
  controller.abort();
  const client = makeClient(fetchMock, { tokenProvider });
  await expect(
    client.post('/records', { amount: 1 }, { signal: controller.signal }),
  ).rejects.toMatchObject({
    code: 'ABORTED',
  });
  expect(tokenProvider).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['@other.example/records', 'records', '//other.example/records'])(
  '拒绝可能改写 API 主机的路径：%s',
  async path => {
    const fetchMock = jest.fn();
    const tokenProvider = jest.fn(() => 'secret-token');
    const client = makeClient(fetchMock, { tokenProvider });
    await expect(client.post(path, {})).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tokenProvider).not.toHaveBeenCalled();
  },
);

test('fetch 忽略 abort 时仍在期限内失败，并向 fetch 传播取消', async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn(
    (_url: string, _init?: RequestInit) => new Promise<Response>(() => {}),
  );
  const client = makeClient(fetchMock, { timeoutMs: 50 });
  const result = client
    .post('/records', { amount: 1 })
    .catch((error: ApiError) => error);
  await jest.advanceTimersByTimeAsync(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(50);
  expect(await result).toMatchObject({ code: 'TIMEOUT' });
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});

test('200 非 JSON 为 INVALID_RESPONSE，保留 HTTP 状态', async () => {
  const client = makeClient(
    jest.fn().mockResolvedValue(textResponse(200, '<html>oops</html>')),
  );
  await expect(client.get('/things')).rejects.toMatchObject({
    code: 'INVALID_RESPONSE',
    status: 200,
  });
});

test.each([null, [], {}, { data: 1 }])(
  '错误响应缺少统一 error 结构：%p',
  async body => {
    const client = makeClient(
      jest.fn().mockResolvedValue(jsonResponse(502, body)),
    );
    await expect(client.get('/things')).rejects.toMatchObject({
      code: 'UNEXPECTED_ERROR_FORMAT',
      status: 502,
    });
  },
);

test.each([
  { code: 123, message: '失败' },
  { code: 'ERROR', message: false },
  { code: '', message: '失败' },
  { code: 'ERROR' },
  ['ERROR', '失败'],
])('错误字段类型/必填值无效时保留 HTTP 状态：%p', async error => {
  const client = makeClient(
    jest.fn().mockResolvedValue(jsonResponse(400, { error })),
  );
  await expect(client.get('/things')).rejects.toMatchObject({
    code: 'UNEXPECTED_ERROR_FORMAT',
    status: 400,
  });
});

test('错误响应体读取失败仍保留已知状态', async () => {
  const client = makeClient(
    jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => {
        throw new Error('stream failed');
      },
    }),
  );
  await expect(client.get('/things')).rejects.toMatchObject({
    code: 'INVALID_RESPONSE',
    status: 502,
  });
});

test('响应体持续 pending 也受请求超时约束', async () => {
  jest.useFakeTimers();
  const client = makeClient(
    jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    }),
    { timeoutMs: 50 },
  );
  const result = client.get('/things').catch((error: ApiError) => error);
  await jest.advanceTimersByTimeAsync(51);
  expect(await result).toMatchObject({ code: 'TIMEOUT' });
  expect(jest.getTimerCount()).toBe(0);
});
