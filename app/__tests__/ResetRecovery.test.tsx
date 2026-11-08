import React from 'react';
import {
  act,
  fireEvent,
  render,
  waitFor,
  userEvent,
} from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { Linking } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { RootNavigator } from '../src/navigation/RootNavigator';
import * as resetLinks from '../src/auth/resetLink';
import { Vault } from '../src/auth/vault';

test('取消重置后较早的恢复不能开放资料保存，迟到成功停用原令牌', async () => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
  let vault: Vault = {
    active: {
      token: 'a'.repeat(43),
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
    changes: [],
    revocations: [],
  };
  const parser = jest.spyOn(resetLinks, 'parseResetLink').mockReturnValueOnce({
    challengeId: 'c'.repeat(32),
    secret: 's'.repeat(43),
  });
  (Linking.getInitialURL as jest.Mock).mockResolvedValueOnce(
    'https://reset.example.test/reset',
  );
  const response = (data: unknown) => ({
    status: 200,
    ok: true,
    json: async () => ({ data }),
  });
  let release!: (value: ReturnType<typeof response>) => void;
  const http = jest.fn(async (url: string) => {
    if (url.endsWith('/auth/password-resets')) {
      return new Promise<ReturnType<typeof response>>(resolve => {
        release = resolve;
      });
    }
    return response(
      url.endsWith('/auth/me')
        ? { userId: 'person' }
        : {
            account: 'student',
            school: null,
            grade: null,
            avatarUrl: null,
            version: 1,
          },
    );
  });
  const manager = new SessionManager(
    'https://api.example.com',
    {
      read: async () => vault,
      write: async value => {
        vault = value;
      },
    },
    http as unknown as typeof fetch,
  );
  try {
    const view = await render(
      <SafeAreaProvider>
        <SessionProvider manager={manager}>
          <NavigationContainer>
            <RootNavigator />
          </NavigationContainer>
        </SessionProvider>
      </SafeAreaProvider>,
    );
    await waitFor(() => expect(view.getByLabelText('新密码')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('新密码'), 'newPassword123');
    await fireEvent.changeText(
      view.getByLabelText('确认新密码'),
      'newPassword123',
    );
    await userEvent
      .setup()
      .press(view.getByRole('button', { name: '确认重置密码' }));
    await waitFor(() => expect(release).toBeDefined());
    await fireEvent.press(view.getByRole('button', { name: '取消' }));
    await fireEvent.press(
      view.getByRole('button', { name: '重新确认登录状态' }),
    );
    await waitFor(() =>
      expect(
        view.getByRole('button', { name: '重新确认登录状态' }),
      ).toBeTruthy(),
    );
    expect(manager.snapshot().status).toBe('blocked');
    expect(view.queryByRole('button', { name: '编辑个人资料' })).toBeNull();
    expect(() => manager.scope()).toThrow();
    await act(async () => {
      release(response({ reset: true }));
    });
    await waitFor(() =>
      expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
    );
    expect(vault.active).toBeUndefined();
    expect(http.mock.calls.some(([url]) => url.endsWith('/users/me'))).toBe(
      false,
    );
  } finally {
    parser.mockRestore();
  }
});
