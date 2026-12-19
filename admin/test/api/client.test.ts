import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, newIdempotencyKey, isSessionInvalid } from '../../src/api/client';
import { createEndpoints, publishBody } from '../../src/api/endpoints';

const BASE = 'https://ledger.invalid';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function recordingFetch(responder: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url, init: init ?? {} });
    return responder(url, init ?? {});
  };
  return { calls, impl };
}

describe('ApiClient 请求契约', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('成功响应解包 data', async () => {
    const { impl } = recordingFetch(() => jsonResponse({ data: { userId: 'a'.repeat(32) } }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/auth/me')).resolves.toEqual({ userId: 'a'.repeat(32) });
  });

  it('错误响应映射为 ApiError，保留状态码与业务码', async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse({ error: { code: 'ADMIN_REQUIRED', message: '需要管理员权限' } }, 403),
    );
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/admin/announcements')).rejects.toMatchObject({
      status: 403,
      code: 'ADMIN_REQUIRED',
      message: '需要管理员权限',
    });
  });

  it('没有 data 包裹的成功响应被判为契约不符', async () => {
    // 服务端契约是 { data }；拿到裸对象说明是别的服务或代理在应答。
    const { impl } = recordingFetch(() => jsonResponse({ items: [] }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/admin/announcements')).rejects.toBeInstanceOf(ApiError);
  });

  it('非 JSON 的错误响应按状态码归因，不回显响应原文', async () => {
    const { impl } = recordingFetch(
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    );
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/admin/announcements')).rejects.toMatchObject({
      status: 502,
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('令牌只出现在 Authorization 头，不进入查询串或请求体', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { ok: true } }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    client.setToken('t'.repeat(43));
    await client.request('/admin/announcements');
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/admin/announcements`);
    expect(call.url).not.toContain('t'.repeat(43));
    expect(new Headers(call.init.headers).get('authorization')).toBe(`Bearer ${'t'.repeat(43)}`);
    expect(call.init.body).toBeUndefined();
    expect(call.init.cache).toBe('no-store');
  });

  it('写操作携带幂等键头', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { id: 'x' } }, 201));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    client.setToken('t'.repeat(43));
    await client.request('/admin/announcements', {
      method: 'POST',
      body: { audience: 'all', title: 't', body: 'b' },
      idempotencyKey: 'key-1',
    });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('idempotency-key')).toBe('key-1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(calls[0]!.init.method).toBe('POST');
  });

  it('网络中断归为「结果未确认」：状态 0 且提示不冒充服务端错误', async () => {
    const { impl } = recordingFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/admin/announcements')).rejects.toMatchObject({
      status: 0,
      code: 'SERVICE_UNAVAILABLE',
      message: expect.stringContaining('未确认') as unknown as string,
    });
  });

  it('超时中断请求并给出未确认提示', async () => {
    vi.useFakeTimers();
    const { impl } = recordingFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl, timeoutMs: 50 });
    const promise = client.request('/admin/announcements');
    const assertion = expect(promise).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining('请求超时') as unknown as string,
    });
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it('收到响应头后仍可中断停滞的正文读取', async () => {
    vi.useFakeTimers();
    const { impl } = recordingFetch((_url, init) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"data":'));
        init.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true });
      },
    }), { status: 201 }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl, timeoutMs: 50 });
    const promise = client.request('/admin/announcements', { method: 'POST' });
    const assertion = expect(promise).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining('操作结果未确认') as unknown as string,
    });
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it('204 返回 undefined 而不是解析失败', async () => {
    const { impl } = recordingFetch(() => new Response(null, { status: 204 }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.request('/auth/logout', { method: 'POST' })).resolves.toBeUndefined();
  });

  it('清除令牌后请求不再带 Authorization', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { ok: true } }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    client.setToken('t'.repeat(43));
    client.setToken(null);
    await client.request('/healthz');
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBeNull();
  });
});

describe('isSessionInvalid', () => {
  it('只把 401/403 视为会话失效', () => {
    expect(isSessionInvalid(new ApiError(401, 'AUTHENTICATION_FAILED', 'x'))).toBe(true);
    expect(isSessionInvalid(new ApiError(403, 'ADMIN_REQUIRED', 'x'))).toBe(true);
    expect(isSessionInvalid(new ApiError(503, 'SERVICE_UNAVAILABLE', 'x'))).toBe(false);
    expect(isSessionInvalid(new Error('boom'))).toBe(false);
  });
});

describe('newIdempotencyKey', () => {
  it('满足服务端 22–128 位 URL 安全字符的要求', () => {
    for (let i = 0; i < 50; i += 1) {
      const key = newIdempotencyKey();
      expect(key).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    }
  });

  it('每次生成都不同', () => {
    const keys = new Set(Array.from({ length: 200 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(200);
  });
});

describe('publishBody', () => {
  it('固定 audience 为 all，且不含 account 字段', () => {
    const body = publishBody({ title: '维护通知', body: '周五维护' });
    expect(body).toEqual({ audience: 'all', title: '维护通知', body: '周五维护' });
    expect('account' in body).toBe(false);
  });

  it('忽略草稿里可能混入的额外字段', () => {
    // 即使调用方误传了 account（例如从旧代码复制），也不能出现在请求体里。
    const draft = { title: 't', body: 'b', account: 'alice' } as unknown as {
      title: string;
      body: string;
    };
    expect('account' in publishBody(draft)).toBe(false);
  });
});

describe('createEndpoints', () => {
  it('登录使用 POST 且带幂等键', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { token: 'tok', expiresAt: 'x' } }));
    const endpoints = createEndpoints(new ApiClient({ baseUrl: BASE, fetchImpl: impl }));
    await endpoints.login('admin_a', 'password', 'login-key');
    expect(calls[0]!.url).toBe(`${BASE}/auth/login`);
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('idempotency-key')).toBe('login-key');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      account: 'admin_a',
      password: 'password',
    });
  });

  it('发布请求体不含 account，audience 固定为 all', async () => {
    const { calls, impl } = recordingFetch(() =>
      jsonResponse({ data: { id: 'a'.repeat(32) } }, 201),
    );
    const endpoints = createEndpoints(new ApiClient({ baseUrl: BASE, fetchImpl: impl }));
    await endpoints.publish({ title: '维护通知', body: '周五维护' }, 'publish-key');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ audience: 'all', title: '维护通知', body: '周五维护' });
    expect('account' in body).toBe(false);
  });

  it('按页请求公告，用户筛选值独立编码', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { items: [], page: 1, total: 0 } }));
    const endpoints = createEndpoints(new ApiClient({ baseUrl: BASE, fetchImpl: impl }));
    await endpoints.history(3);
    await endpoints.users('nickname=a+b%26c', 2);
    expect(calls[1]!.url).toBe(BASE + '/admin/users?nickname=a+b%26c&page=2');
    expect(calls[0]!.url).toBe(`${BASE}/admin/announcements?page=3`);
  });

  it('未指定页码时读取第一页', async () => {
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { items: [], page: 1, total: 0 } }));
    const endpoints = createEndpoints(new ApiClient({ baseUrl: BASE, fetchImpl: impl }));
    await endpoints.history();
    expect(calls[0]!.url).toBe(`${BASE}/admin/announcements?page=1`);
  });

  it('登出请求携带调用方给出的令牌，即使实例令牌已被清空', async () => {
    // 回归：登出时令牌先从内存清掉，再发请求。若登出依赖实例令牌，
    // 请求会没有 Authorization，服务端 401，会话不会被撤销。
    const { calls, impl } = recordingFetch(() => jsonResponse({ data: { loggedOut: true } }));
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    const endpoints = createEndpoints(client);
    client.setToken(null);
    await endpoints.logout('t'.repeat(43));
    expect(calls[0]!.url).toBe(`${BASE}/auth/logout`);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${'t'.repeat(43)}`);
  });

  it('登出失败被吞掉：本地已清令牌，不应因服务端不可达而卡住', async () => {
    const { impl } = recordingFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    const endpoints = createEndpoints(new ApiClient({ baseUrl: BASE, fetchImpl: impl }));
    await expect(endpoints.logout('t'.repeat(43))).resolves.toBeUndefined();
  });

  it('requestBlob 携带 Bearer 令牌、禁缓存并解析文件名', async () => {
    const { calls, impl } = recordingFetch(
      () =>
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="export123.enc"',
          },
        }),
    );
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    client.setToken('t'.repeat(43));
    const result = await client.requestBlob('/admin/account-exports/export123/download');
    expect(result.filename).toBe('export123.enc');
    expect(result.blob.size).toBe(3);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${'t'.repeat(43)}`);
    expect(calls[0]!.init.cache).toBe('no-store');
  });

  it('requestBlob 遇到错误 JSON 映射为 ApiError', async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse({ error: { code: 'NOT_FOUND', message: '请求的资源不存在' } }, 404),
    );
    const client = new ApiClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(client.requestBlob('/admin/backups/missing/artifact')).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});
