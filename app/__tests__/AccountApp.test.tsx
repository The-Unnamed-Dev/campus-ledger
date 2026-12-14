import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import App from '../App';
import * as Keychain from 'react-native-keychain';
import { Linking } from 'react-native';
import { API_BASE_URL } from '../src/api/config';
import * as resetLinks from '../src/auth/resetLink';
import { lightHomeColors } from '../src/theme/homeColors';
import { colors } from '../src/theme/tokens';

const sessionService = `campus-ledger:${encodeURIComponent(API_BASE_URL)}`;
const appearanceService = 'campus-ledger:home-appearance';

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
});

beforeEach(() => {
  jest.clearAllMocks();
  (Keychain.getGenericPassword as jest.Mock).mockResolvedValue(false);
});

test('登录态重置 503 保留原表单和请求身份，显式重试成功后返回登录', async () => {
  const original = globalThis.fetch;
  const parser = jest
    .spyOn(resetLinks, 'parseResetLink')
    .mockReturnValueOnce({
      challengeId: 'c'.repeat(32),
      secret: 's'.repeat(43),
    });
  (Linking.getInitialURL as jest.Mock).mockResolvedValueOnce(
    'https://reset.example.test/reset',
  );
  const savedSession = {
    password: JSON.stringify({
      active: {
        token: 'a'.repeat(43),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      },
      changes: [],
      revocations: [],
    }),
  };
  (Keychain.getGenericPassword as jest.Mock).mockImplementation(async (options?: { service?: string }) =>
    options?.service === sessionService ? savedSession : false,
  );
  const keys: string[] = [];
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/auth/password-resets')) {
      keys.push((init.headers as Headers).get('Idempotency-Key')!);
    }
    const status =
      url.endsWith('/auth/password-resets') && keys.length === 1 ? 503 : 200;
    return {
      status,
      ok: status === 200,
      json: async () => ({ data: { userId: 'person' } }),
      text: async () =>
        JSON.stringify({
          error: { code: 'SERVICE_UNAVAILABLE', message: 'safe' },
        }),
    };
  }) as unknown as typeof fetch;
  try {
    const view = await render(<App />);
    await waitFor(() => expect(view.getByRole('header', { name: '设置新密码' })).toHaveStyle({
      color: lightHomeColors.text,
    }));
    await fireEvent.changeText(view.getByLabelText('新密码'), 'password123');
    await fireEvent.changeText(
      view.getByLabelText('确认新密码'),
      'password123',
    );
    await fireEvent.press(view.getByRole('button', { name: '确认重置密码' }));
    await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
    expect(view.getByLabelText('新密码').props.value).toBe('password123');
    await fireEvent.press(view.getByRole('button', { name: '确认重置密码' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  } finally {
    globalThis.fetch = original;
    parser.mockRestore();
  }
});

test('冷启动无凭据显示登录表单和操作语义', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  expect(view.getByLabelText('账号')).toBeTruthy();
  expect(view.getByLabelText('密码').props.secureTextEntry).toBe(true);
  expect(view.queryByText('记下每一笔，慢慢积攒生活')).toBeNull();
});
test('密码可切换显示，未填写表单不发登录请求', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '显示密码' }));
  expect(view.getByLabelText('密码').props.secureTextEntry).toBe(false);
  await fireEvent.press(view.getByRole('button', { name: '登录' }));
  await waitFor(() => expect(view.getAllByRole('alert').length).toBe(2));
});
test('注册页仅显示手机验证并可返回登录', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '注册新账号' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '注册新账号' }));
  await waitFor(() => expect(view.getByLabelText('确认密码')).toBeTruthy());
  expect(view.getByLabelText('手机号')).toBeTruthy();
  expect(view.getByLabelText('验证码')).toBeTruthy();
  expect(view.getByRole('button', { name: '发送验证码' })).toBeTruthy();
  expect(view.queryByLabelText('邮箱')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '返回登录' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
});
test('找回密码按新版 PRD 展示验证码界面且占位不发请求', async () => {
  const requests = jest.spyOn(globalThis, 'fetch');
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '忘记密码？' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '忘记密码？' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '重置密码' })).toBeTruthy(),
  );
  expect(view.getByLabelText('验证码')).toBeTruthy();
  expect(view.getByLabelText('注册手机号')).toBeTruthy();
  expect(view.getByRole('button', { name: '发送验证码' })).toBeTruthy();
  expect(view.queryByLabelText('注册邮箱')).toBeNull();
  expect(view.getByLabelText('新密码')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '重置密码' }));
  await waitFor(() => expect(view.getByText('找回密码暂未接入')).toBeTruthy());
  expect(requests).not.toHaveBeenCalled();
  requests.mockRestore();
});
test('密钥失效显示恢复与本机退出入口，不显示业务页面', async () => {
  (Keychain.getGenericPassword as jest.Mock).mockImplementation(async (options?: { service?: string }) => {
    if (options?.service === sessionService) throw new Error('key invalid');
    return false;
  });
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '重新确认登录状态' })).toBeTruthy(),
  );
  expect(view.getByRole('button', { name: '退出本机账户' })).toBeTruthy();
  expect(view.queryByRole('button', { name: '编辑个人资料' })).toBeNull();
});

test.each([
  { appearance: 'light', titleColor: lightHomeColors.text, errorColor: lightHomeColors.danger },
  { appearance: 'dark', titleColor: colors.text, errorColor: colors.danger },
])('冷启动断网时，确认登录状态沿用已保存的 $appearance 主题', async ({ appearance, titleColor, errorColor }) => {
  let finishAppearanceRead!: () => void;
  const appearanceRead = new Promise(resolve => {
    finishAppearanceRead = () => resolve({ password: appearance });
  });
  const savedSession = {
    password: JSON.stringify({
      active: {
        token: 'b'.repeat(43),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      },
      changes: [],
      revocations: [],
    }),
  };
  (Keychain.getGenericPassword as jest.Mock).mockImplementation(async ({ service }: { service: string }) => {
    if (service === sessionService) return savedSession;
    if (service === appearanceService) return appearanceRead;
    return false;
  });
  const original = globalThis.fetch;
  const requests = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockRejectedValue(new TypeError('Network request failed'));
  globalThis.fetch = requests;
  try {
    const view = await render(<App />);
    await waitFor(() => expect(requests).toHaveBeenCalledWith(
      expect.stringMatching(/\/auth\/me$/),
      expect.objectContaining({ method: 'GET' }),
    ));
    expect(view.getByRole('progressbar', { name: '正在恢复账户' })).toBeTruthy();
    expect(view.queryByRole('header', { name: '确认登录状态' })).toBeNull();
    await act(async () => finishAppearanceRead());
    expect(view.getByRole('header', { name: '确认登录状态' })).toHaveStyle({ color: titleColor });
    expect(view.getByRole('alert')).toHaveStyle({ color: errorColor });
    expect(view.getByRole('button', { name: '退出本机账户' })).toBeTruthy();
  } finally {
    globalThis.fetch = original;
  }
});

test.each(['issue', 'confirm'])(
  '注册 %s 固化 503 保留原键确认，用户明确结束后使用新键恢复',
  async phase => {
    const original = globalThis.fetch;
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const keys: string[] = [];
    const http = jest.fn(async (url: string, init?: RequestInit) => {
      const target =
        phase === 'issue' ? '/auth/registration-challenges' : '/auth/register';
      const isTarget = url.endsWith(target);
      if (isTarget) {
        keys.push((init!.headers as Headers).get('Idempotency-Key')!);
      }
      const status = isTarget && keys.length <= 2 ? 503 : 200;
      return {
        status,
        ok: status === 200,
        text: async () =>
          JSON.stringify({
            error: { code: 'SERVICE_UNAVAILABLE', message: 'failed' },
          }),
        json: async () => ({
          data: {
            challengeId: 'c'.repeat(32),
            expiresAt: new Date(now + 600000).toISOString(),
            retryAfterSeconds: 60,
          },
        }),
      };
    });
    globalThis.fetch = http as unknown as typeof fetch;
    try {
      const view = await render(<App />);
      await waitFor(() =>
        expect(view.getByRole('button', { name: '注册新账号' })).toBeTruthy(),
      );
      await fireEvent.press(view.getByRole('button', { name: '注册新账号' }));
      await waitFor(() => expect(view.getByLabelText('确认密码')).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText('账号'), 'student');
      await fireEvent.changeText(view.getByLabelText('密码'), 'password123');
      await fireEvent.changeText(
        view.getByLabelText('确认密码'),
        'password123',
      );
      await fireEvent.changeText(view.getByLabelText('手机号'), '13800138000');
      await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
      if (phase === 'confirm') {
        await waitFor(() => expect(view.getByLabelText('验证码')).toBeTruthy());
        await fireEvent.changeText(view.getByLabelText('验证码'), '123456');
        await fireEvent.press(view.getByRole('button', { name: '验证并注册' }));
      }
      await waitFor(() =>
        expect(
          view.getByRole('button', { name: '结束原申请并重新获取验证码' }),
        ).toBeTruthy(),
      );
      if (phase === 'issue') {
        expect(
          view.getByRole('button', { name: '结束原申请并重新获取验证码' }).props
            .accessibilityState.disabled,
        ).toBe(true);
        now += 61000;
        await act(async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 1100));
        });
      }
      const submit = phase === 'issue' ? '发送验证码' : '验证并注册';
      await fireEvent.press(view.getByRole('button', { name: submit }));
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[0]).toBe(keys[1]);
      if (phase === 'issue') {
        now += 61000;
        await act(async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 1100));
        });
      }
      await fireEvent.press(
        view.getByRole('button', {
          name:
            phase === 'issue'
              ? '结束原申请并重新获取验证码'
              : '结束原确认并重新注册',
        }),
      );
      await fireEvent.press(view.getByRole('button', { name: submit }));
      await waitFor(() => expect(keys).toHaveLength(3));
      expect(keys[2]).not.toBe(keys[0]);
      await waitFor(() =>
        expect(
          view.getByText(
            phase === 'issue'
              ? '验证码已受理，请查收短信。'
              : '注册成功，请返回登录',
          ),
        ).toBeTruthy(),
      );
    } finally {
      globalThis.fetch = original;
      clock.mockRestore();
    }
  },
);
