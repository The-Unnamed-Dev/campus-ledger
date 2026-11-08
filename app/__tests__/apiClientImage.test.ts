import { ApiClient } from '../src/api/client';

test('头像二进制读取包含认证和禁止缓存头，返回 Blob', async () => {
  const blob = { size: 12, type: 'image/png' } as Blob;
  const http = jest.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'image/png' }),
    blob: async () => blob,
  }));
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    tokenProvider: () => 'token',
    fetchImpl: http as unknown as typeof fetch,
  });
  expect(await client.getImage('/users/me/avatar')).toBe(blob);
  const headers = (http.mock.calls as unknown as [string, RequestInit][])[0][1]
    .headers as Headers;
  expect(headers.get('Authorization')).toBe('Bearer token');
  expect(headers.get('Cache-Control')).toBe('no-store');
  expect(headers.get('Accept')).toBe('image/png,image/jpeg');
});

test.each([
  { size: 0, type: 'image/png' },
  { size: 2097153, type: 'image/png' },
  { size: 12, type: 'text/html' },
])('头像非法内容 %j 被拒绝', async blob => {
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': blob.type }),
      blob: async () => blob,
    })) as unknown as typeof fetch,
  });
  await expect(client.getImage('/users/me/avatar')).rejects.toMatchObject({
    code: 'INVALID_IMAGE',
  });
});

test('二进制响应体超时仍有界结束且清理计时器', async () => {
  jest.useFakeTimers();
  try {
    const client = new ApiClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 50,
      fetchImpl: jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/png' }),
        blob: () => new Promise(() => {}),
      })) as unknown as typeof fetch,
    });
    const result = client.getImage('/users/me/avatar').catch(error => error);
    await jest.advanceTimersByTimeAsync(51);
    expect(await result).toMatchObject({ code: 'TIMEOUT' });
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test.each(['image/png', 'IMAGE/PNG; charset=binary'])(
  'Android Blob.type 为空时由合法响应头 %s 生成同字节的有类型视图',
  async header => {
    const typed = { size: 12, type: 'image/png' } as Blob;
    const slice = jest.fn(() => typed);
    const blob = { size: 12, type: '', slice } as unknown as Blob;
    const http = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': header }),
      blob: async () => blob,
    }));
    const client = new ApiClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: http as unknown as typeof fetch,
    });
    expect(await client.getImage('/users/me/avatar')).toBe(typed);
    expect(slice).toHaveBeenCalledWith(0, 12, 'image/png');
  },
);

test('响应头与非空 Blob 类型矛盾时仍拒绝', async () => {
  const http = jest.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'image/png' }),
    blob: async () => ({ size: 12, type: 'image/jpeg' }),
  }));
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: http as unknown as typeof fetch,
  });
  await expect(client.getImage('/users/me/avatar')).rejects.toMatchObject({
    code: 'INVALID_IMAGE',
  });
});

test.each([undefined, 'text/html', 'application/octet-stream'])(
  '空 Blob 类型不能绕过非法响应头 %s',
  async mime => {
    const http = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(mime ? { 'Content-Type': mime } : {}),
      blob: async () => ({ size: 12, type: '', slice: jest.fn() }),
    }));
    const client = new ApiClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: http as unknown as typeof fetch,
    });
    await expect(client.getImage('/users/me/avatar')).rejects.toMatchObject({
      code: 'INVALID_IMAGE',
    });
  },
);
