import { SessionManager } from '../src/auth/session';
import { changePassword } from '../src/auth/passwordChange';
import { PasswordReset } from '../src/auth/passwordReset';
import { ApiError } from '../src/api/client';
import { emptyVault, SecureStore, Vault } from '../src/auth/storage';
import { waitFor } from '@testing-library/react-native';

const oldToken = 'a'.repeat(43),
  newToken = 'b'.repeat(43);
const expiresAt = new Date(Date.now() + 86400000).toISOString();
const credentials = { token: oldToken, expiresAt };
function response(status: number, data: unknown) {
  return {
    status,
    ok: status < 300,
    json: async () =>
      status < 300 ? { data } : { error: { code: data, message: 'safe' } },
    text: async () =>
      JSON.stringify({ error: { code: data, message: 'safe' } }),
  };
}
function setup(value: Vault = emptyVault(), clearReports?: () => Promise<void>) {
  let stored = value;
  const store: SecureStore = {
    read: jest.fn(async () => stored),
    write: jest.fn(async next => {
      stored = next;
    }),
  };
  const http = jest.fn(async (url: string) => {
    if (url.endsWith('/auth/login')) {
      return response(200, { token: newToken, expiresAt });
    }
    if (url.endsWith('/auth/logout')) {
      return response(200, { loggedOut: true });
    }
    return response(200, { userId: 'user-a' });
  });
  const manager = new SessionManager(
    'https://api.example.com',
    store,
    http as unknown as typeof fetch,
    undefined,
    clearReports,
  );
  return { manager, http, store, stored: () => stored };
}

test('恢复同一会话保留合法分享，退出清理失败时阻断换号，清理重试后可登录', async () => {
  const clearReports = jest.fn<Promise<void>, []>()
    .mockRejectedValueOnce(new Error('report file remains'))
    .mockResolvedValue(undefined);
  const { manager, http, stored } = setup({ ...emptyVault(), active: credentials }, clearReports);
  await manager.restore();
  expect(manager.snapshot().status).toBe('authenticated');
  expect(clearReports).not.toHaveBeenCalled();
  const scope = manager.reportScope();
  await manager.logout();
  expect(manager.snapshot().status).toBe('blocked');
  expect(scope.signal.aborted).toBe(true);
  expect(stored().active).toEqual(credentials);
  await expect(manager.login({ account: 'another', password: 'test' }, 'request')).rejects.toThrow();
  expect(http.mock.calls.some(([url]) => url.endsWith('/auth/login'))).toBe(false);
  await manager.logout();
  expect(stored().active).toBeUndefined();
  expect(manager.snapshot().status).toBe('guest');
  await manager.login({ account: 'another', password: 'test' }, 'request');
  expect(manager.snapshot().status).toBe('authenticated');
});

test.each(['network', 'timeout', '503'])(
  '改密 %s 结果未知保留身份，跨冷启动阻断同一凭据，重新登录恢复写入',
  async failure => {
    const { manager, http, store, stored } = setup({
      ...emptyVault(),
      active: credentials,
    });
    await manager.restore();
    const old = manager.scope();
    if (failure === '503') {
      http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
    } else {
      http.mockRejectedValueOnce(
        failure === 'timeout'
          ? new ApiError('TIMEOUT', '请求超时')
          : new Error(failure),
      );
    }
    await expect(
      changePassword(
        manager,
        'student',
        { oldPassword: 'old', newPassword: 'new' },
        'k'.repeat(32),
      ),
    ).rejects.toThrow();
    expect(manager.snapshot().status).toBe('blocked');
    expect(stored().active).toEqual({
      ...credentials,
      passwordWrite: { kind: 'change', key: 'k'.repeat(32) },
    });
    expect(manager.changeReceipt('student')).toBe('k'.repeat(32));
    const count = http.mock.calls.length;
    await expect(old.client.patch('/users/me', {})).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(count);
    expect(() => manager.scope()).toThrow();
    const restarted = new SessionManager(
      'https://api.example.com',
      store,
      http as unknown as typeof fetch,
    );
    expect(() => restarted.scope()).toThrow();
    await restarted.restore();
    expect(restarted.snapshot().status).toBe('blocked');
    expect(http).toHaveBeenCalledTimes(count);
    await restarted.logout();
    await restarted.login(
      { account: 'student', password: 'pass' },
      'new-login',
    );
    expect(http.mock.calls.at(-1)![0]).toContain('/auth/me');
    await restarted.scope().client.patch('/users/me', {});
    expect(http.mock.calls.at(-1)![0]).toContain('/users/me');
  },
);

test.each([true, false])(
  '重置请求取消/卸载=%s 后旧成功响应不能退出新账号',
  async cancel => {
    const { manager, http } = setup();
    await manager.restore();
    let release!: (value: ReturnType<typeof response>) => void;
    http.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
    );
    const reset = new PasswordReset(manager);
    const task = reset.submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'key',
    );
    await waitFor(() => expect(release).toBeDefined());
    if (cancel) {
      reset.cancel();
    }
    await manager.login({ account: 'other', password: 'pass' }, 'login');
    release(response(200, {}));
    expect(await task).toBe(false);
    expect(manager.snapshot().status).toBe('authenticated');
    expect(manager.scope().token).toBe(newToken);
    expect(http.mock.calls.some(([url]) => url.endsWith('/auth/logout'))).toBe(
      false,
    );
  },
);

test('登录态重置取消后阻断写入，迟到失败不会破坏恢复后的会话', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  let reject!: (error: Error) => void;
  http.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  const reset = new PasswordReset(manager);
  const task = reset.submit(
    { challengeId: 'c', secret: 's', password: 'new' },
    'key',
  );
  task.catch(() => undefined);
  await waitFor(() => expect(reject).toBeDefined());
  reset.cancel();
  expect(() => manager.scope()).toThrow();
  expect(stored().active).toEqual({
    ...credentials,
    passwordWrite: { kind: 'reset', key: 'key' },
  });
  await manager.restore();
  expect(manager.snapshot().status).toBe('blocked');
  reject(new Error('lost'));
  await expect(task).rejects.toThrow();
  expect(manager.snapshot().status).toBe('blocked');
  // 结果仍未知时，较早的只读结果及冷启动均不能绕过凭据标记。
  await manager.restore();
  expect(manager.snapshot().status).toBe('blocked');
  await manager.logout();
  await manager.login({ account: 'student', password: 'pass' }, 'new-login');
  expect(manager.snapshot().status).toBe('authenticated');
});

test.each(['same-token', 'new-token', 'same-account-new-token'])(
  '取消重置并恢复 %s 后，迟到成功只停用原凭据',
  async mode => {
    const { manager, http, stored } = setup({
      ...emptyVault(),
      active: credentials,
    });
    await manager.restore();
    const old = manager.scope();
    let release!: (value: ReturnType<typeof response>) => void;
    http.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
    );
    const reset = new PasswordReset(manager);
    const task = reset.submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'reset',
    );
    await waitFor(() => expect(release).toBeDefined());
    const before = http.mock.calls.length;
    await expect(old.client.patch('/users/me', {})).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(before);
    reset.cancel();
    await manager.restore();
    expect(manager.snapshot().status).toBe('blocked');
    expect(stored().active?.token).toBe(oldToken);
    if (mode !== 'same-token') {
      await manager.logout();
      await manager.login(
        {
          account: mode === 'same-account-new-token' ? 'student' : 'other',
          password: 'pass',
        },
        'login',
      );
    }
    release(response(200, {}));
    await task;
    if (mode === 'same-token') {
      expect(manager.snapshot().status).toBe('guest');
      expect(stored().active).toBeUndefined();
      expect(() => manager.scope()).toThrow();
    } else {
      expect(manager.scope().token).toBe(newToken);
      expect(stored().active?.token).toBe(newToken);
      const revocations = (
        http.mock.calls as unknown as [string, RequestInit][]
      ).filter(([url]) => url.endsWith('/auth/logout'));
      expect(revocations).toHaveLength(1);
      expect((revocations[0][1].headers as Headers).get('Authorization')).toBe(
        `Bearer ${oldToken}`,
      );
    }
  },
);

test.each([401, 503])('二进制头像 %s 复用会话错误处理', async status => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  http.mockResolvedValueOnce(response(status, 'SERVICE_UNAVAILABLE'));
  await expect(
    manager.scope().client.getImage('/users/me/avatar'),
  ).rejects.toMatchObject({ status });
  expect(manager.snapshot().status).toBe(
    status === 401 ? 'guest' : 'authenticated',
  );
  expect(stored().active?.token).toBe(status === 401 ? undefined : oldToken);
});

test('迟到头像 401 不会退出新令牌', async () => {
  const { manager, http } = setup({ ...emptyVault(), active: credentials });
  await manager.restore();
  let release!: (value: ReturnType<typeof response>) => void;
  http.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve;
      }),
  );
  const old = manager
    .scope()
    .client.getImage('/users/me/avatar')
    .catch(error => error);
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await manager.logout();
  await manager.login({ account: 'other', password: 'pass' }, 'new');
  release(response(401, 'AUTHENTICATION_FAILED'));
  await old;
  expect(manager.scope().token).toBe(newToken);
});

test.each(['resolve', 'reject'])(
  '头像 401 清理期间已退出并登录新令牌，旧清理 %s 不覆盖新会话',
  async outcome => {
    const { store, http, stored } = setup({
      ...emptyVault(),
      active: credentials,
    });
    const clear = jest.fn(async () => {});
    const manager = new SessionManager(
      'https://api.example.com',
      store,
      http as unknown as typeof fetch,
      clear,
    );
    await manager.restore();
    let complete!: () => void;
    clear.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          complete = () =>
            outcome === 'resolve' ? resolve() : reject(new Error('cache'));
        }),
    );
    http.mockResolvedValueOnce(response(401, 'AUTHENTICATION_FAILED'));
    const old = manager
      .scope()
      .client.getImage('/users/me/avatar')
      .catch(error => error);
    await waitFor(() => expect(complete).toBeDefined());
    await manager.logout();
    await manager.login({ account: 'other', password: 'pass' }, 'login');
    complete();
    await old;
    expect(manager.scope().token).toBe(newToken);
    expect(stored().active?.token).toBe(newToken);
  },
);

test('重置 503 不清除有效凭据，同一凭据持续阻断，重新登录恢复', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
  await expect(
    new PasswordReset(manager).submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'key',
    ),
  ).rejects.toThrow();
  expect(() => manager.scope()).toThrow();
  expect(stored().active).toEqual({
    ...credentials,
    passwordWrite: { kind: 'reset', key: 'key' },
  });
  await manager.restore();
  expect(() => manager.scope()).toThrow();
  await manager.restore();
  expect(() => manager.scope()).toThrow();
  await manager.logout();
  await manager.login({ account: 'student', password: 'pass' }, 'new-login');
  expect(manager.scope().token).toBe(newToken);
});

test('图片清理失败阻断退出与换号，重试完成后才开放登录', async () => {
  const { store, http } = setup({ ...emptyVault(), active: credentials });
  const clear = jest.fn(async () => {});
  const manager = new SessionManager(
    'https://api.example.com',
    store,
    http as unknown as typeof fetch,
    clear,
  );
  await manager.restore();
  clear.mockRejectedValueOnce(new Error('cache'));
  await manager.logout();
  expect(manager.snapshot().status).toBe('blocked');
  await expect(
    manager.login({ account: 'other', password: 'pass' }, 'key'),
  ).rejects.toThrow();
  await manager.logout();
  expect(manager.snapshot().status).toBe('guest');
  expect(clear).toHaveBeenCalledTimes(3);
});
test('空安全存储进入未登录态，禁止业务请求', async () => {
  const { manager, http } = setup();
  await manager.restore();
  expect(manager.snapshot().status).toBe('guest');
  expect(http).not.toHaveBeenCalled();
  expect(() => manager.scope()).toThrow('请先确认登录状态');
});

test('正常退出及撤销重试成功不发布技术性成功提示，失败仍保留恢复入口', async () => {
  const { manager, http } = setup({ ...emptyVault(), active: credentials });
  await manager.restore();
  await manager.logout();
  expect(manager.snapshot()).toMatchObject({ status: 'guest', pending: 0 });
  expect(manager.snapshot().notice).toBeUndefined();
  await manager.login({ account: 'student', password: 'pass' }, 'login');
  http.mockRejectedValueOnce(new Error('offline'));
  await manager.logout();
  expect(manager.snapshot().pending).toBe(1);
  expect(manager.snapshot().notice).toContain('尚未确认');
  await manager.revokePending();
  expect(manager.snapshot().pending).toBe(0);
  expect(manager.snapshot().notice).toBeUndefined();
});

test.each([true, false])(
  '普通请求已取得令牌但尚未发出时，开始密码操作也会阻止该写请求，signal=%s',
  async signal => {
    const { manager, http } = setup({ ...emptyVault(), active: credentials });
    await manager.restore();
    const scope = manager.scope();
    let operation!: ReturnType<SessionManager['beginPasswordWrite']>;
    const count = http.mock.calls.length;
    await expect(
      scope.client.patch(
        '/users/me',
        {
          toJSON() {
            operation = manager.beginPasswordWrite('reset', 'key');
            return {};
          },
        },
        signal ? { signal: scope.signal } : {},
      ),
    ).rejects.toMatchObject({
      code: signal ? 'ABORTED' : 'SESSION_UNCONFIRMED',
    });
    await operation.ready;
    expect(http).toHaveBeenCalledTimes(count);
    await operation.finish('rejected');
    expect(manager.scope().token).toBe(oldToken);
  },
);

test('重置成功的界面回调异常也停用原凭据；明确拒绝后的标记清理失败保持阻断', async () => {
  const first = setup({ ...emptyVault(), active: credentials });
  await first.manager.restore();
  await expect(
    new PasswordReset(first.manager).submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'key',
      () => {
        throw new Error('ui');
      },
    ),
  ).rejects.toThrow('ui');
  expect(first.manager.snapshot().status).toBe('guest');
  expect(first.stored().active).toBeUndefined();
  const second = setup({ ...emptyVault(), active: credentials });
  await second.manager.restore();
  const write = (second.store.write as jest.Mock).getMockImplementation()!;
  (second.store.write as jest.Mock)
    .mockImplementationOnce(write)
    .mockRejectedValueOnce(new Error('disk'));
  second.http.mockResolvedValueOnce(response(400, 'VALIDATION_ERROR'));
  await expect(
    new PasswordReset(second.manager).submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'key',
    ),
  ).rejects.toThrow();
  expect(second.manager.snapshot().status).toBe('blocked');
  await second.manager.restore();
  expect(() => second.manager.scope()).toThrow();
});

test('密码操作身份保存失败时不发请求；结果未知时新键不能绕过原凭据标记', async () => {
  const { manager, http, store } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  const before = http.mock.calls.length;
  (store.write as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await expect(
    new PasswordReset(manager).submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'first',
    ),
  ).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(before);
  await manager.restore();
  http.mockRejectedValueOnce(new Error('network'));
  await expect(
    new PasswordReset(manager).submit(
      { challengeId: 'c', secret: 's', password: 'new' },
      'original',
    ),
  ).rejects.toThrow();
  const count = http.mock.calls.length;
  await expect(
    new PasswordReset(manager).submit(
      { challengeId: 'c', secret: 's', password: 'other' },
      'different',
    ),
  ).rejects.toThrow('原密码操作尚未确认');
  expect(http).toHaveBeenCalledTimes(count);
});
test('冷启动先只读确认，再开放业务请求', async () => {
  const { manager, http } = setup({ ...emptyVault(), active: credentials });
  expect(() => manager.scope()).toThrow();
  await manager.restore();
  expect(http.mock.calls[0][0]).toBe('https://api.example.com/auth/me');
  expect(manager.snapshot().status).toBe('authenticated');
  expect(manager.scope().token).toBe(oldToken);
});
test('过期凭据被清除，不能恢复', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: { ...credentials, expiresAt: '2020-01-01' },
  });
  await manager.restore();
  expect(manager.snapshot().status).toBe('guest');
  expect(stored().active).toBeUndefined();
  expect(http).not.toHaveBeenCalled();
});
test('安全存储读取失败保持阻断，不回落明文', async () => {
  const { manager, store, http } = setup();
  (store.read as jest.Mock).mockRejectedValue(new Error('key invalid'));
  await manager.restore();
  expect(manager.snapshot().status).toBe('blocked');
  expect(http).not.toHaveBeenCalled();
  expect(() => manager.scope()).toThrow();
});
test('用户确认本机退出后可清除失效密钥材料，并说明远程撤销未知', async () => {
  const { manager, store } = setup();
  const reset = jest.fn(async () => undefined);
  store.reset = reset;
  (store.read as jest.Mock).mockRejectedValueOnce(new Error('invalid key'));
  await manager.restore();
  await manager.logout();
  expect(reset).toHaveBeenCalledTimes(1);
  expect(manager.snapshot().status).toBe('guest');
  expect(manager.snapshot().notice).toContain('撤销尚未确认');
});
test('冷启动503保留有效凭据但阻止写请求，恢复后可重试', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
  await manager.restore();
  expect(manager.snapshot().status).toBe('blocked');
  expect(stored().active).toEqual(credentials);
  expect(() => manager.scope()).toThrow();
  await manager.restore();
  expect(manager.snapshot().status).toBe('authenticated');
});
test('登录保存失败会尝试撤销签发会话，不进入已登录态', async () => {
  const { manager, store, http } = setup();
  await manager.restore();
  (store.write as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await expect(
    manager.login({ account: 'student', password: 'password' }, 'key'),
  ).rejects.toThrow('安全会话保存失败');
  expect(manager.snapshot().status).not.toBe('authenticated');
  expect(http.mock.calls.some(([url]) => url.endsWith('/auth/logout'))).toBe(
    true,
  );
});
test('登出立即停用旧请求，远程撤销失败只保留安全撤销凭据', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  const scope = manager.scope();
  http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
  const task = manager.logout();
  expect(scope.current()).toBe(false);
  expect(scope.signal.aborted).toBe(true);
  expect(() => manager.scope()).toThrow();
  await task;
  expect(stored().active).toBeUndefined();
  expect(stored().revocations).toEqual([credentials]);
  expect(manager.snapshot().notice).toContain('尚未确认');
  await manager.revokePending();
  expect(stored().revocations).toEqual([]);
});
test('登出清理失败阻断后续登录，重试可恢复', async () => {
  const { manager, store } = setup({ ...emptyVault(), active: credentials });
  await manager.restore();
  (store.write as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await manager.logout();
  expect(manager.snapshot().status).toBe('blocked');
  await manager.logout();
  expect(manager.snapshot().status).toBe('guest');
});

test('登出保存失败后重新确认也不能恢复持久化的旧会话', async () => {
  const { manager, store, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  (store.write as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await manager.logout();
  expect(stored().active).toEqual(credentials);
  await manager.restore();
  expect(manager.snapshot().status).toBe('guest');
  expect(stored().active).toBeUndefined();
});

test('全部安全写入失败时仍尝试撤销新签发会话', async () => {
  const { manager, store, http } = setup();
  await manager.restore();
  (store.write as jest.Mock).mockRejectedValue(new Error('key invalid'));
  await expect(
    manager.login({ account: 'student', password: 'password' }, 'key'),
  ).rejects.toThrow();
  expect(manager.snapshot().status).toBe('blocked');
  expect(http.mock.calls.some(([url]) => url.endsWith('/auth/logout'))).toBe(
    true,
  );
});
test('旧会话迟到401不会清除后来登录的新会话', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  const old = manager.scope();
  let finish!: (value: ReturnType<typeof response>) => void;
  http.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const pending = old.client.get('/late').catch(error => error);
  await waitFor(() => expect(finish).toBeDefined());
  await manager.logout();
  await manager.login({ account: 'student', password: 'password' }, 'same-key');
  finish(response(401, 'AUTHENTICATION_FAILED'));
  await pending;
  expect(manager.snapshot().status).toBe('authenticated');
  expect(stored().active?.token).toBe(newToken);
  expect(old.current()).toBe(false);
});
test('当前会话401清除活动凭据，503不会清除', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
  await expect(manager.scope().client.get('/failed')).rejects.toMatchObject({
    status: 503,
  });
  expect(manager.snapshot().status).toBe('authenticated');
  http.mockResolvedValueOnce(response(401, 'AUTHENTICATION_FAILED'));
  await expect(manager.scope().client.get('/expired')).rejects.toMatchObject({
    status: 401,
  });
  expect(manager.snapshot().status).toBe('guest');
  expect(stored().active).toBeUndefined();
});
test('改密未知状态按账号隔离并跨冷启动保留，不保存密码', async () => {
  const { manager, store, stored } = setup();
  await manager.restore();
  await manager.rememberChange('student', 'k'.repeat(32));
  const restarted = new SessionManager('https://api.example.com', store);
  await restarted.restore();
  expect(restarted.changeReceipt('student')).toBe('k'.repeat(32));
  expect(restarted.changeReceipt('other')).toBeUndefined();
  expect(Object.keys(stored().changes[0]).sort()).toEqual(['account', 'key']);
});
test('迟到的安全存储读取不能复活已退出的会话', async () => {
  const { manager, store } = setup();
  let finish!: (value: Vault) => void;
  (store.read as jest.Mock).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const restoring = manager.restore();
  await Promise.resolve();
  await Promise.resolve();
  await manager.logout();
  finish({ ...emptyVault(), active: credentials });
  await restoring;
  expect(manager.snapshot().status).toBe('guest');
  expect(() => manager.scope()).toThrow();
});

test('改密参数拒绝清理待确认状态，503保留待确认身份', async () => {
  const { manager, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  http.mockResolvedValueOnce(response(400, 'VALIDATION_ERROR'));
  await expect(
    changePassword(
      manager,
      'student',
      { oldPassword: 'oldpass', newPassword: 'newpass' },
      'first',
    ),
  ).rejects.toMatchObject({ status: 400 });
  expect(manager.changeReceipt('student')).toBeUndefined();
  expect(stored().active?.passwordWrite).toBeUndefined();
  expect(manager.scope().token).toBe(oldToken);
  http.mockResolvedValueOnce(response(503, 'SERVICE_UNAVAILABLE'));
  await expect(
    changePassword(
      manager,
      'student',
      { oldPassword: 'oldpass', newPassword: 'newpass' },
      'second',
    ),
  ).rejects.toMatchObject({ status: 503 });
  expect(manager.changeReceipt('student')).toBe('second');
});
test('改密成功后回执清理失败也退出已撤销会话', async () => {
  const { manager, store } = setup({ ...emptyVault(), active: credentials });
  await manager.restore();
  const original = (store.write as jest.Mock).getMockImplementation()!;
  (store.write as jest.Mock)
    .mockImplementationOnce(original)
    .mockImplementationOnce(original)
    .mockRejectedValueOnce(new Error('disk'));
  await expect(
    changePassword(
      manager,
      'student',
      { oldPassword: 'oldpass', newPassword: 'newpass' },
      'key',
    ),
  ).rejects.toThrow('安全会话保存失败');
  expect(manager.snapshot().status).toBe('guest');
  expect(() => manager.scope()).toThrow();
});
test('清理迟到的改密回执不删除较新的请求身份', async () => {
  const { manager } = setup();
  await manager.restore();
  await manager.rememberChange('student', 'new');
  await manager.clearChange('student', 'old');
  expect(manager.changeReceipt('student')).toBe('new');
});
test('退出期间迟到的持久化保存不能复活旧会话或丢失撤销待办', async () => {
  const { manager, store, http, stored } = setup({
    ...emptyVault(),
    active: credentials,
  });
  await manager.restore();
  const write = (store.write as jest.Mock).getMockImplementation()!;
  let release!: () => void;
  (store.write as jest.Mock).mockImplementationOnce(async value => {
    await new Promise<void>(resolve => {
      release = resolve;
    });
    await write(value);
  });
  const metadata = manager.rememberChange('student', 'k'.repeat(32));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const logout = manager.logout();
  release();
  await metadata;
  await logout;
  expect(stored().active).toBeUndefined();
  expect(stored().changes[0].account).toBe('student');
  expect(http.mock.calls.some(([url]) => url.endsWith('/auth/logout'))).toBe(
    true,
  );
  const restarted = new SessionManager(
    'https://api.example.com',
    store,
    http as unknown as typeof fetch,
  );
  await restarted.restore();
  expect(restarted.snapshot().status).toBe('guest');
});
