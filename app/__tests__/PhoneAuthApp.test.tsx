import { fireEvent, render, waitFor } from '@testing-library/react-native';
import App from '../App';
import * as Keychain from 'react-native-keychain';
import { API_BASE_URL } from '../src/api/config';
import * as phoneAuth from '../src/auth/phoneAuth';

test('SMS retry renews the key after confirmed unavailability and reuses it after a dropped response', async () => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  const originalFetch = globalThis.fetch;
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  const now = Date.now();
  let clock = now;
  const date = jest.spyOn(Date, 'now').mockImplementation(() => clock);
  const requestKeys: Array<string | null> = [];
  let finishRetry: (() => void) | undefined;
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe('/auth/phone/registration/challenges');
    requestKeys.push((init.headers as Headers).get('Idempotency-Key'));
    if (requestKeys.length === 1) {
      return new Response(
        JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'safe' } }),
        { status: 503 },
      );
    }
    if (requestKeys.length === 2) {
      await new Promise<void>(resolve => { finishRetry = resolve; });
      throw new Error('connection closed');
    }
    return new Response(
      JSON.stringify({
        data: {
          challengeId: 'retry-challenge',
          expiresAt: new Date(clock + 300_000).toISOString(),
          retryAfterSeconds: 60,
        },
      }),
      { status: 202 },
    );
  }) as unknown as typeof fetch;
  try {
    const view = await render(<App />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: '注册新账号' })).toBeTruthy(),
    );
    await fireEvent.press(view.getByRole('button', { name: '注册新账号' }));
    await fireEvent.changeText(view.getByLabelText('账号'), 'new_account');
    await fireEvent.changeText(view.getByLabelText('手机号'), '13900001234');
    await fireEvent.changeText(view.getByLabelText('密码'), 'current-password');
    await fireEvent.changeText(view.getByLabelText('确认密码'), 'current-password');
    const requestCode = () => view.getByRole('button', { name: '发送验证码' });
    await fireEvent.press(requestCode());
    await waitFor(() =>
      expect(view.getByRole('button', { name: '60 秒后可重发' })).toBeDisabled(),
    );
    expect(view.getByLabelText('验证码')).toBeTruthy();
    clock = now + 61_000;
    await waitFor(() => expect(requestCode()).toBeEnabled(), { timeout: 2500 });
    const retry = fireEvent.press(requestCode());
    try {
      await waitFor(() => {
        expect(requestCode()).toHaveProp('accessibilityState', expect.objectContaining({ busy: true }));
        expect(view.getByText('服务暂时不可用，请稍后重试')).toBeOnTheScreen();
      });
    } finally {
      finishRetry?.();
      await retry;
    }
    await waitFor(() => expect(view.getByText(/网络中断/)).toBeTruthy());
    await fireEvent.press(requestCode());
    await waitFor(() => expect(view.getByLabelText('验证码')).toBeTruthy());
    expect(requestKeys).toHaveLength(3);
    expect(requestKeys.every(Boolean)).toBe(true);
    expect(requestKeys[1]).not.toBe(requestKeys[0]);
    expect(requestKeys[2]).toBe(requestKeys[1]);
  } finally {
    date.mockRestore();
    mode.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

test('production phone recovery resubmits the same complete request after losing its response', async () => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  const originalFetch = globalThis.fetch;
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  const writes: Array<{ path: string; body: unknown; key: string | null }> = [];
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body as string);
    writes.push({
      path,
      body,
      key: (init.headers as Headers).get('Idempotency-Key'),
    });
    if (path.endsWith('/challenges')) {
      expect((init.headers as Headers).get('X-Phone-Reset-Feedback')).toBe('binding-v1');
      if (body.phone === '+8613900000000') {
        return new Response(
          JSON.stringify({ error: { code: 'PHONE_RESET_MISMATCH', message: 'safe' } }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            challengeId: 'known-challenge',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            retryAfterSeconds: 60,
          },
        }),
        { status: 202 },
      );
    }
    if (writes.filter(write => write.path.endsWith('/confirm')).length === 1) {
      throw new Error('connection closed');
    }
    return new Response(JSON.stringify({ data: { reset: true } }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  try {
    const view = await render(<App />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: '忘记密码？' })).toBeTruthy(),
    );
    expect(view.getByPlaceholderText('请输入注册时填写的账号')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '忘记密码？' }));
    await fireEvent.changeText(view.getByLabelText('账号'), 'Person');
    await fireEvent.changeText(view.getByLabelText('已绑定手机号'), '123');
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    expect(await view.findByText('请输入中国大陆手机号，可加 +86')).toBeTruthy();
    expect(writes).toHaveLength(0);
    await fireEvent.changeText(view.getByLabelText('已绑定手机号'), '13900000000');
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    expect(await view.findByText('账号或手机号输入有误，请核对后重试')).toBeTruthy();
    expect(view.getByRole('button', { name: '发送验证码' })).toBeEnabled();
    await fireEvent.changeText(
      view.getByLabelText('已绑定手机号'),
      '13800000000',
    );
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    expect(await view.findByRole('button', { name: '60 秒后可重发' })).toBeDisabled();
    expect(view.queryByText(/若未收到短信/)).toBeNull();
    await fireEvent.changeText(view.getByLabelText('验证码'), '001234');
    await fireEvent.changeText(view.getByLabelText('新密码'), 'new-password');
    await fireEvent.changeText(
      view.getByLabelText('确认新密码'),
      'new-password',
    );
    await fireEvent.press(view.getByRole('button', { name: '重置密码' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '确认原操作结果' })).toBeTruthy(),
    );
    await fireEvent.press(view.getByRole('button', { name: '确认原操作结果' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
    );
    expect(writes[1]).toMatchObject({
      path: '/auth/phone/password-reset/challenges',
      body: { account: 'person', phone: '+8613800000000' },
    });
    expect(writes[2]).toEqual(writes[3]);
    expect(writes[2]).toMatchObject({
      path: '/auth/phone/password-reset/confirm',
      body: {
        account: 'person',
        phone: '+8613800000000',
        challengeId: 'known-challenge',
        code: '001234',
        newPassword: 'new-password',
      },
    });
    expect(writes[2].key).not.toBe(writes[1].key);
  } finally {
    mode.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

test('the settings flow verifies the current phone before sending to the new phone', async () => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  const originalFetch = globalThis.fetch;
  const token = 'q'.repeat(43);
  const userId = 'test-user';
  const savedSession = {
    password: JSON.stringify({
      active: {
        token,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      changes: [],
      revocations: [],
    }),
  };
  const sessionService = `campus-ledger:${encodeURIComponent(API_BASE_URL)}`;
  const readKeychain = Keychain.getGenericPassword as jest.Mock;
  readKeychain.mockImplementation(async (options?: { service?: string }) =>
    options?.service === sessionService ? savedSession : false,
  );
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  const writes: Array<{
    path: string;
    body: unknown;
    key: string | null;
    auth: string | null;
  }> = [];
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.startsWith('/auth/phone/rebind/')) {
      const headers = init.headers as Headers;
      writes.push({
        path,
        body: JSON.parse(init.body as string),
        key: headers.get('Idempotency-Key'),
        auth: headers.get('Authorization'),
      });
    }
    if (path.endsWith('/old-challenges') || path.endsWith('/new-challenges')) {
      return new Response(
        JSON.stringify({
          data: {
            challengeId: path.endsWith('/old-challenges')
              ? 'old-challenge'
              : 'new-challenge',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            retryAfterSeconds: 60,
          },
        }),
        { status: 202 },
      );
    }
    if (path.endsWith('/rebind/confirm')) {
      return new Response(JSON.stringify({ data: { rebound: true } }));
    }
    if (path === '/auth/me') {
      return new Response(
        JSON.stringify({
          data: {
            userId,
            phoneBinding: { state: 'bound', maskedPhone: '+86139****1234' },
          },
        }),
      );
    }
    if (path === '/users/me') {
      return new Response(
        JSON.stringify({
          data: {
            userId,
            account: 'person',
            nickname: null,
            school: null,
            grade: null,
            avatarUrl: null,
            version: 1,
          },
        }),
      );
    }
    if (path === '/auth/logout') {
      return new Response(null, { status: 204 });
    }
    return new Response(
      JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'safe' },
      }),
      { status: 503 },
    );
  }) as unknown as typeof fetch;

  try {
    const view = await render(<App />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: '设置' })).toBeTruthy(),
    );
    await fireEvent.press(view.getByRole('button', { name: '设置' }));
    expect(view.queryByText('绑定、更换手机号或修改密码')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '手机号与安全' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '更换手机号' })).toBeTruthy(),
    );
    expect(view.getByText('已绑定手机号：+86139****1234')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '更换手机号' }));
    await fireEvent.changeText(
      view.getByLabelText('当前密码'),
      'current-password',
    );
    await fireEvent.changeText(
      view.getByLabelText('新手机号'),
      '+8613800000000',
    );
    expect(view.queryByLabelText('新号验证码')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '发送旧号验证码' }));
    expect((await view.findByLabelText('新号验证码')).props.editable).toBe(false);
    await fireEvent.changeText(view.getByLabelText('旧号验证码'), '002345');
    await fireEvent.press(
      view.getByRole('button', { name: '验证旧号并向新号发码' }),
    );
    await waitFor(() => expect(view.getByLabelText('新号验证码').props.editable).toBe(true));
    await fireEvent.changeText(view.getByLabelText('新号验证码'), '003456');
    await fireEvent.press(view.getByRole('button', { name: '确认换绑' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
    );
    expect(writes.map(({ path, body }) => ({ path, body }))).toEqual([
      {
        path: '/auth/phone/rebind/old-challenges',
        body: { oldPassword: 'current-password', newPhone: '+8613800000000' },
      },
      {
        path: '/auth/phone/rebind/new-challenges',
        body: {
          oldPassword: 'current-password',
          newPhone: '+8613800000000',
          oldChallengeId: 'old-challenge',
          oldCode: '002345',
        },
      },
      {
        path: '/auth/phone/rebind/confirm',
        body: {
          oldPassword: 'current-password',
          newPhone: '+8613800000000',
          oldChallengeId: 'old-challenge',
          newChallengeId: 'new-challenge',
          newCode: '003456',
        },
      },
    ]);
    expect(new Set(writes.map(write => write.key)).size).toBe(3);
    expect(writes.map(write => write.auth)).toEqual(
      Array(3).fill('Bearer ' + token),
    );
  } finally {
    readKeychain.mockReset();
    readKeychain.mockResolvedValue(false);
    mode.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

test.each([
  {
    state: 'unbound',
    actionLabel: '绑定手机号',
    maskedPhone: null,
    operation: 'binding',
    passwordLabel: '当前密码',
    submitLabel: '确认绑定',
    issued: { oldPassword: 'current-password', phone: '+8613900001234' },
    confirmation: {},
    result: { bound: true },
  },
  {
    state: 'bound',
    actionLabel: '修改密码',
    maskedPhone: '+86139****1234',
    operation: 'password-change',
    passwordLabel: '旧密码',
    submitLabel: '确认修改密码',
    issued: { oldPassword: 'current-password' },
    confirmation: { newPassword: 'next-password' },
    result: { changed: true },
  },
])('the profile page reaches the protected $operation flow', async scenario => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  const originalFetch = globalThis.fetch;
  const token = (scenario.state === 'unbound' ? 'b' : 'p').repeat(43);
  const userId = 'test-user';
  let maskedPhone = scenario.maskedPhone;
  const writes: Array<{ path: string; body: unknown; auth: string | null }> = [];
  const session = {
    password: JSON.stringify({
      active: { token, expiresAt: new Date(Date.now() + 600_000).toISOString() },
      changes: [],
      revocations: [],
    }),
  };
  // 首页外观偏好与会话共用同一个 Keychain mock，按 service 区分返回，
  // 避免外观读取消耗一次性返回值后会话恢复读空而停在登录页。
  const readKeychain = Keychain.getGenericPassword as jest.Mock;
  readKeychain.mockImplementation(async (options?: { service?: string }) =>
    options?.service === 'campus-ledger:home-appearance' ? false : session,
  );
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/auth/me') {
      return new Response(JSON.stringify({
        data: {
          userId,
          phoneBinding: { state: maskedPhone ? 'bound' : 'unbound', maskedPhone },
        },
      }));
    }
    if (path === '/users/me') {
      return new Response(JSON.stringify({
        data: {
          userId,
          account: 'person',
          nickname: null,
          school: null,
          grade: null,
          avatarUrl: null,
          version: 1,
        },
      }));
    }
    if (path.startsWith('/auth/phone/')) {
      writes.push({
        path,
        body: JSON.parse(init.body as string),
        auth: (init.headers as Headers).get('Authorization'),
      });
      if (path.endsWith('/challenges')) {
        return new Response(JSON.stringify({
          data: {
            challengeId: 'protected-challenge',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            retryAfterSeconds: 60,
          },
        }), { status: 202 });
      }
      maskedPhone = '+86139****1234';
      return new Response(JSON.stringify({ data: scenario.result }));
    }
    if (path === '/auth/logout') {
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;

  try {
    const view = await render(<App />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
    );
    await waitFor(() => expect(view.getByText('person')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    expect(view.queryByRole('button', { name: '发送验证码' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '手机号与安全' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: scenario.actionLabel })).toBeTruthy(),
    );
    if (scenario.state === 'bound') {
      expect(view.queryByRole('button', { name: '绑定手机号' })).toBeNull();
    }
    await fireEvent.press(view.getByRole('button', { name: scenario.actionLabel }));
    await fireEvent.changeText(view.getByLabelText(scenario.passwordLabel), 'current-password');
    if (scenario.state === 'unbound') {
      await fireEvent.changeText(view.getByLabelText('手机号'), '13900001234');
    }
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    await waitFor(() => expect(view.getByLabelText('验证码')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('验证码'), '002345');
    if (scenario.state === 'bound') {
      await fireEvent.changeText(view.getByLabelText('新密码'), 'next-password');
      await fireEvent.changeText(view.getByLabelText('确认新密码'), 'next-password');
    }
    await fireEvent.press(view.getByRole('button', { name: scenario.submitLabel }));
    if (scenario.state === 'bound') {
      await waitFor(() => expect(view.getByRole('button', { name: '登录' })).toBeTruthy());
    } else {
      await waitFor(() => expect(view.getByText('手机号已绑定')).toBeTruthy());
      await fireEvent.press(view.getByRole('button', { name: '返回' }));
      await waitFor(() => expect(view.getByRole('button', { name: '更换手机号' })).toBeTruthy());
    }
    expect(writes).toEqual([
      {
        path: '/auth/phone/' + scenario.operation + '/challenges',
        body: scenario.issued,
        auth: 'Bearer ' + token,
      },
      {
        path: '/auth/phone/' + scenario.operation + '/confirm',
        body: {
          ...scenario.issued,
          ...scenario.confirmation,
          challengeId: 'protected-challenge',
          code: '002345',
        },
        auth: 'Bearer ' + token,
      },
    ]);
  } finally {
    readKeychain.mockReset();
    readKeychain.mockResolvedValue(false);
    mode.mockRestore();
    globalThis.fetch = originalFetch;
  }
});

test('注册页自动生成账号以当前输入为前缀', async () => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  const originalFetch = globalThis.fetch;
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  const bodies: unknown[] = [];
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === '/auth/account-suggestions') {
      bodies.push(JSON.parse(init.body as string));
      return new Response(
        JSON.stringify({ data: { account: 'stu_8f3k2' } }),
        { status: 200 },
      );
    }
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
  try {
    const view = await render(<App />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: '注册新账号' })).toBeTruthy(),
    );
    await fireEvent.press(view.getByRole('button', { name: '注册新账号' }));
    await fireEvent.changeText(view.getByLabelText('账号'), 'Stu_');
    await fireEvent.press(view.getByRole('button', { name: '自动生成账号' }));
    await waitFor(() =>
      expect(view.getByLabelText('账号').props.value).toBe('stu_8f3k2'),
    );
    expect(bodies).toEqual([{ prefix: 'stu_' }]);
    expect(view.getByText('已生成可用账号')).toBeTruthy();
  } finally {
    mode.mockRestore();
    globalThis.fetch = originalFetch;
  }
});
