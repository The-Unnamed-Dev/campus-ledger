import { ApiClient } from '../src/api/client';

const variants = [
  ['content-type', 'authorization', 'accept'],
  ['CONTENT-TYPE', 'AUTHORIZATION', 'ACCEPT'],
  ['CoNtEnT-TyPe', 'AuThOrIzAtIoN', 'AcCePt'],
];

function setup(token?: string | null) {
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: null }),
  });
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    tokenProvider: () => token,
    fetchImpl: fetchMock,
  });
  return { client, fetchMock };
}

test.each(variants)(
  '%s / %s / %s 按 HTTP 大小写无关语义覆盖',
  async (contentType, authorization, accept) => {
    const { client, fetchMock } = setup('provider-test-token');
    await client.post(
      '/records',
      { amount: 1 },
      {
        headers: {
          [contentType]: 'text/plain',
          [authorization]: 'Bearer caller-test-token',
          [accept]: 'application/problem+json',
          'X-Trace-Id': 'test-trace',
        },
      },
    );

    // 使用 RN Jest preset 的真实 whatwg-fetch Headers，不能只看对象键。
    const headers = new Headers(fetchMock.mock.calls[0][1].headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer provider-test-token');
    expect(headers.get('Accept')).toBe('application/problem+json');
    expect(headers.get('X-Trace-Id')).toBe('test-trace');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

test('同一次调用中的多个大小写变体也按顺序覆盖，不拼接', async () => {
  const { client, fetchMock } = setup('provider-test-token');
  await client.post(
    '/records',
    {},
    {
      headers: {
        Accept: 'text/plain',
        accept: 'application/problem+json',
        Authorization: 'Bearer first-test-token',
        AUTHORIZATION: 'Bearer second-test-token',
        'Content-Type': 'text/plain',
        'content-type': 'application/json',
        'X-Trace': 'first',
        'x-trace': 'last',
      },
    },
  );
  const headers = new Headers(fetchMock.mock.calls[0][1].headers);
  expect(headers.get('accept')).toBe('application/problem+json');
  expect(headers.get('authorization')).toBe('Bearer provider-test-token');
  expect(headers.get('content-type')).toBe('application/json');
  expect(headers.get('x-trace')).toBe('last');
});

test.each([undefined, null, ''])(
  'provider 返回 %p 时保留调用方令牌',
  async token => {
    const { client, fetchMock } = setup(token);
    await client.get('/records', {
      headers: { authorization: 'Bearer caller-test-token' },
    });
    const headers = new Headers(fetchMock.mock.calls[0][1].headers);
    expect(headers.get('authorization')).toBe('Bearer caller-test-token');
  },
);

test('无令牌和请求体时只有默认 Accept，不伪造其他头', async () => {
  const { client, fetchMock } = setup();
  await client.get('/records');
  const headers = new Headers(fetchMock.mock.calls[0][1].headers);
  expect(headers.get('accept')).toBe('application/json');
  expect(headers.has('authorization')).toBe(false);
  expect(headers.has('content-type')).toBe(false);
});

test('没有 JSON 请求体时保留调用方 Content-Type', async () => {
  const { client, fetchMock } = setup();
  await client.post('/records', undefined, {
    headers: { 'content-type': 'text/plain' },
  });
  expect(
    new Headers(fetchMock.mock.calls[0][1].headers).get('content-type'),
  ).toBe('text/plain');
  expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
});
