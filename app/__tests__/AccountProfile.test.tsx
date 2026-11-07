import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { RootNavigator } from '../src/navigation/RootNavigator';
import { launchImageLibrary } from 'react-native-image-picker';

function reply(status: number, data: unknown) {
  return {
    status,
    ok: status < 300,
    json: async () => ({ data }),
    text: async () =>
      JSON.stringify({ error: { code: data, message: 'safe' } }),
  };
}
async function setup(failed = false) {
  let vault = {
    active: {
      token: 'a'.repeat(43),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    revocations: [],
    changes: [],
  };
  const profile = {
    userId: 'person',
    account: 'student',
    school: null,
    grade: null,
    version: 3,
    avatarUrl: null,
  };
  const http = jest.fn(async (url: string) =>
    url.endsWith('/auth/me')
      ? reply(200, { userId: 'person' })
      : failed
      ? reply(503, 'SERVICE_UNAVAILABLE')
      : reply(200, profile),
  );
  const manager = new SessionManager(
    'https://api.example.com',
    {
      read: async () => vault,
      write: async value => {
        vault = value as typeof vault;
      },
    },
    http as unknown as typeof fetch,
  );
  const view = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <NavigationContainer>
          <RootNavigator />
        </NavigationContainer>
      </SessionProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() =>
    expect(view.getByRole('button', { name: '退出登录' })).toBeTruthy(),
  );
  return { view, http };
}
beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
});

test('空资料提供待完善状态，编辑后携带版本和幂等身份', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  expect(view.getByText('学校：待完善')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('学校')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('学校'), '同济大学');
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText('个人资料已保存')).toBeTruthy());
  const request = (http.mock.calls as unknown as [string, RequestInit][]).find(
    ([, options]) => options.method === 'PATCH',
  )![1];
  expect(JSON.parse(request.body as string)).toEqual({
    school: '同济大学',
    grade: null,
    version: 3,
  });
  expect((request.headers as Headers).get('Idempotency-Key')).toMatch(
    /^[a-f0-9]{48}$/,
  );
});
test('资料服务失败保留错误和重试入口，不显示伪造空资料', async () => {
  const { view } = await setup(true);
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
  expect(view.queryByText('学校：待完善')).toBeNull();
  expect(view.getByRole('button', { name: '重新读取资料' })).toBeTruthy();
});
test('取消系统选图不发头像上传请求', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '从相册选择头像' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '从相册选择头像' }));
  await waitFor(() => expect(launchImageLibrary).toHaveBeenCalled());
  expect(
    (http.mock.calls as unknown as [string, RequestInit][]).some(
      ([, options]) => options.method === 'PUT',
    ),
  ).toBe(false);
});
test('选图返回超限文件时，在读取图片前拒绝上传', async () => {
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [
      { uri: 'file:///large.png', type: 'image/png', fileSize: 3145728 },
    ],
  });
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '从相册选择头像' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '从相册选择头像' }));
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
  expect(
    http.mock.calls.some(([url]) => url.endsWith('/users/me/avatar')),
  ).toBe(false);
});
test('两次新密码不一致时不发起改密', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '修改密码' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '修改密码' }));
  await waitFor(() => expect(view.getByLabelText('旧密码')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('旧密码'), 'oldPassword');
  await fireEvent.changeText(view.getByLabelText('新密码'), 'newPassword');
  await fireEvent.changeText(
    view.getByLabelText('确认新密码'),
    'differentPassword',
  );
  await fireEvent.press(view.getByRole('button', { name: '确认修改密码' }));
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
  expect(
    http.mock.calls.some(([url]) => url.endsWith('/auth/password/change')),
  ).toBe(false);
});
