import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { NativeModules } from 'react-native';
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
async function setup(failed = false, avatarStatus?: number) {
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
    avatarUrl: avatarStatus ? '/users/me/avatar' : null,
  };
  const http = jest.fn(async (url: string) =>
    url.endsWith('/auth/me')
      ? reply(200, { userId: 'person' })
      : url.endsWith('/users/me/avatar') && avatarStatus
      ? reply(avatarStatus, 'AVATAR_FAILURE')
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
        <NavigationContainer
          initialState={{ index: 0, routes: [{ name: 'Account' }] }}
        >
          <RootNavigator />
        </NavigationContainer>
      </SessionProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() =>
    expect(
      view.getByRole('button', {
        name: avatarStatus === 401 ? '登录' : '退出登录',
      }),
    ).toBeTruthy(),
  );
  return { view, http, manager, vault: () => vault };
}
beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
});

test('正常退出回到登录页，不显示本机或服务端撤销成功提示', async () => {
  const { view, manager } = await setup();
  await act(async () => {
    await manager.logout();
  });
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  expect(view.queryByText('已退出本机，服务端会话已撤销')).toBeNull();
  expect(view.queryByText('已退出本机，正在确认服务端撤销')).toBeNull();
  expect(manager.snapshot().notice).toBeUndefined();
});

test('头像临时失败后只显示头像重试，不常驻资料刷新按钮', async () => {
  const { view, http } = await setup(false, 503);
  await waitFor(() => expect(view.getByText('头像暂时无法读取')).toBeTruthy());
  const avatars = () =>
    http.mock.calls.filter(([url]) => url.endsWith('/users/me/avatar'));
  expect(avatars()).toHaveLength(1);
  expect(view.queryByRole('button', { name: '重新读取资料' })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '重试头像' }));
  await waitFor(() => expect(avatars()).toHaveLength(2));
  expect(
    http.mock.calls.filter(([url]) => url.endsWith('/users/me')),
  ).toHaveLength(1);
});

test('头像当前凭据 401 进入登录入口，503 保留会话', async () => {
  const { view, manager, vault } = await setup(false, 503);
  await waitFor(() => expect(view.getByText('头像暂时无法读取')).toBeTruthy());
  expect(manager.snapshot().status).toBe('authenticated');
  expect(vault().active).toBeDefined();
  await view.unmount();
  const expired = await setup(false, 401);
  await waitFor(() =>
    expect(expired.view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  expect(expired.manager.snapshot().status).toBe('guest');
  expect(expired.vault().active).toBeUndefined();
});

test('空资料提供待完善状态，编辑后携带版本和幂等身份', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  expect(view.getByText('学校：待完善')).toBeTruthy();
  expect(view.queryByRole('button', { name: '重新读取资料' })).toBeNull();
  expect(view.queryByRole('button', { name: '重试' })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('学校')).toBeTruthy());
  expect(view.queryByRole('button', { name: '重新读取资料' })).toBeNull();
  expect(view.queryByRole('button', { name: '更新资料' })).toBeNull();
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
test('资料服务失败才提供重试，恢复后移除重试入口', async () => {
  const { view, http } = await setup(true);
  await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
  expect(view.queryByText('学校：待完善')).toBeNull();
  expect(view.getByRole('button', { name: '重试' })).toBeTruthy();
  http.mockResolvedValueOnce(
    reply(200, {
      userId: 'person',
      account: 'student',
      school: null,
      grade: null,
      version: 3,
      avatarUrl: null,
    }),
  );
  await fireEvent.press(view.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(view.getByText('学校：待完善')).toBeTruthy());
  expect(view.queryByRole('button', { name: '重试' })).toBeNull();
});

test('保存版本冲突才提供更新入口，更新版本时保留草稿并能重新保存', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('学校')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('学校'), '学校草稿');
  await fireEvent.changeText(view.getByLabelText('年级'), '年级草稿');
  http.mockResolvedValueOnce(reply(409, 'HTTP_ERROR'));
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '更新资料' })).toBeTruthy(),
  );
  const profile = {
    userId: 'person',
    account: 'student',
    school: '其他设备',
    grade: null,
    version: 4,
    avatarUrl: null,
  };
  http.mockResolvedValueOnce(reply(200, profile));
  await fireEvent.press(view.getByRole('button', { name: '更新资料' }));
  expect(view.getByLabelText('学校').props.value).toBe('学校草稿');
  expect(view.getByLabelText('年级').props.value).toBe('年级草稿');
  expect(view.queryByRole('button', { name: '更新资料' })).toBeNull();
  http.mockResolvedValueOnce(reply(200, {})).mockResolvedValueOnce(
    reply(200, {
      ...profile,
      school: '学校草稿',
      grade: '年级草稿',
      version: 5,
    }),
  );
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText('个人资料已保存')).toBeTruthy());
  const patches = (
    http.mock.calls as unknown as [string, RequestInit][]
  ).filter(([, init]) => init.method === 'PATCH');
  expect(JSON.parse(patches[1][1].body as string)).toMatchObject({
    school: '学校草稿',
    grade: '年级草稿',
    version: 4,
  });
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

test('编辑学校和年级后上传头像保留草稿，原生文件在读取后清理', async () => {
  const { view, http } = await setup();
  await waitFor(() =>
    expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('学校')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('学校'), '同济大学');
  await fireEvent.changeText(view.getByLabelText('年级'), '大二');
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [{ uri: 'file:///picked.jpg', type: 'image/jpeg', fileSize: 24 }],
  });
  const original = globalThis.fetch;
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  try {
    await fireEvent.press(view.getByRole('button', { name: '从相册选择头像' }));
    await waitFor(() =>
      expect(view.getByRole('button', { name: '上传头像' })).toBeTruthy(),
    );
    expect(NativeModules.PrivateImages.clearPicker).toHaveBeenCalled();
    http.mockResolvedValueOnce(reply(503, 'SERVICE_UNAVAILABLE'));
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByText('头像已保存')).toBeTruthy());
    expect(view.getByLabelText('学校').props.value).toBe('同济大学');
    expect(view.getByLabelText('年级').props.value).toBe('大二');
    expect(
      http.mock.calls.some(([url]) => url.endsWith('/users/me/avatar')),
    ).toBe(true);
    const uploads = (
      http.mock.calls as unknown as [string, RequestInit][]
    ).filter(([, options]) => options.method === 'PUT');
    expect(uploads).toHaveLength(2);
    expect((uploads[0][1].headers as Headers).get('Idempotency-Key')).toBe(
      (uploads[1][1].headers as Headers).get('Idempotency-Key'),
    );
    const cleared = NativeModules.PrivateImages.clearPrivate.mock.calls.length;
    await view.unmount();
    expect(
      NativeModules.PrivateImages.clearPrivate.mock.calls.length,
    ).toBeGreaterThan(cleared);
  } finally {
    globalThis.fetch = original;
  }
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
