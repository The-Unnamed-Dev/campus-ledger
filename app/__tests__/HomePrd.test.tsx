import React from 'react';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { launchImageLibrary } from 'react-native-image-picker';
import { NativeModules, Text } from 'react-native';
import campusTile from '../src/assets/splash-c-campus-tile-v3.png';
import { Sheet } from '../src/components/Sheet';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import * as phoneAuth from '../src/auth/phoneAuth';
import { clearAvatarCache } from '../src/screens/account/profileState';
import { RootNavigator } from '../src/navigation/RootNavigator';

jest.mock('../src/auth/registrationMode', () => ({
  directRegistrationEnabled: jest.fn(() => true),
}));

function reply(status: number, data: unknown) {
  return {
    status,
    ok: status < 300,
    json: async () => ({ data }),
    text: async () =>
      JSON.stringify({ error: { code: data, message: 'safe' } }),
  };
}

type Profile = {
  userId: string;
  account: string;
  nickname: string | null;
  school: string | null;
  grade: string | null;
  version: number;
  avatarUrl: string | null;
};

async function setup(guest = false, clearPrivateData?: () => Promise<void>) {
  let vault = {
    active: guest
      ? undefined
      : {
          token: 'a'.repeat(43),
          expiresAt: new Date(Date.now() + 86400000).toISOString(),
        },
    revocations: [],
    changes: [],
  };
  const budgets: Record<string, { amount: string; version: number }> = {};
  let current: Profile = {
    userId: 'person',
    account: 'student',
    nickname: null,
    school: '同济大学',
    grade: '大二',
    version: 3,
    avatarUrl: null,
  };
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/auth/me')) {
      return reply(200, { userId: 'person' });
    }
    if (url.endsWith('/auth/dev-registration')) {
      return reply(201, { registered: true });
    }
    if (url.endsWith('/auth/login')) {
      return reply(200, {
        token: 'b'.repeat(43),
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      });
    }
    if (url.endsWith('/auth/logout')) {
      return reply(200, {});
    }
    if (url.endsWith('/game/builds/sync')) {
      return reply(503, 'GAME_UNAVAILABLE');
    }
    if (url.includes('/budgets')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body as string);
        budgets[`${body.period}:${body.start}`] = {
          amount: Number(body.amount).toFixed(2),
          version: body.expectedVersion + 1,
        };
        return reply(200, {
          period: body.period,
          start: body.start,
          end: body.start,
          budget: budgets[`${body.period}:${body.start}`],
        });
      }
      const query = new URL(url).searchParams;
      const key = `${query.get('period')}:${query.get('start')}`;
      const budget = budgets[key] ?? null;
      return reply(200, {
        period: query.get('period'),
        start: query.get('start'),
        end: query.get('start'),
        budget,
        progress: {
          spent: '0.00',
          remaining: budget ? budget.amount : null,
          ratioBps: budget && budget.amount !== '0.00' ? 0 : null,
          overBudget: false,
        },
      });
    }
    if (url.endsWith('/users/me')) {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body as string);
        current = {
          ...current,
          nickname: body.nickname,
          school: body.school,
          grade: body.grade,
          version: body.version + 1,
        };
        return reply(200, { saved: true, version: current.version });
      }
      return reply(200, current);
    }
    return reply(200, {});
  });
  const manager = new SessionManager(
    'https://api.example.com',
    {
      read: async () => vault,
      write: async value => {
        vault = value as typeof vault;
      },
    },
    http as unknown as typeof fetch,
    clearPrivateData,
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
    expect(
      view.getByRole('button', {
        name: guest ? '登录' : '编辑个人资料',
      }),
    ).toBeTruthy(),
  );
  if (!guest) {
    await waitFor(() => expect(view.getByText('student')).toBeTruthy());
  }
  return { view, http, manager, profile: () => current };
}

const patchCalls = (http: jest.Mock) =>
  (http.mock.calls as unknown as [string, RequestInit][]).filter(
    ([, init]) => init.method === 'PATCH',
  );

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
});

beforeEach(() => {
  jest.clearAllMocks();
  clearAvatarCache();
});

test('登录后进入首页，昵称未设置时用账号兜底且占位不显示假数据', async () => {
  const { view } = await setup();
  expect(view.getByText('student')).toBeTruthy();
  expect(view.queryByText('同济大学 · 大二')).toBeNull();
  expect(view.getByRole('button', { name: '设置' })).toBeTruthy();
  expect(view.getAllByText('—').length).toBeGreaterThan(0);
  // 预算卡读取服务端真实值；其余尚未接入的数字仍为占位。
  await waitFor(() => expect(view.getByText(/本月已支出 ¥0\.00/)).toBeTruthy());
  expect(view.getByText('未设置')).toBeTruthy();
  const bills = view.getByRole('button', { name: '账单' });
  expect(bills.props.accessibilityState.disabled).toBe(false);
  expect(view.getByRole('button', { name: '记一笔' }).props.accessibilityState.disabled).toBe(false);
  expect(view.queryByRole('button', { name: '编辑个人资料' })).toBeTruthy();
});

test('点头像打开个人信息弹层，取消丢弃未提交草稿', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByText('个人信息')).toBeTruthy());
  expect(view.getByText('账号：student')).toBeTruthy();
  expect(view.getByLabelText('昵称').props.value).toBe('');
  await fireEvent.changeText(view.getByLabelText('昵称'), '草稿');
  await fireEvent.press(view.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(view.queryByText('账号：student')).toBeNull());
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称').props.value).toBe(''));
  expect(patchCalls(http)).toHaveLength(0);
});

test('保存资料真实提交昵称并即时刷新首页', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '青禾同学');
  expect(view.queryByLabelText('学校')).toBeNull();
  expect(view.queryByLabelText('年级')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText('青禾同学')).toBeTruthy());
  const [request] = patchCalls(http);
  expect(JSON.parse(request[1].body as string)).toEqual({
    version: 3,
    nickname: '青禾同学',
  });
  expect((request[1].headers as Headers).get('Idempotency-Key')).toMatch(
    /^[a-f0-9]{48}$/,
  );
});

test('只选择头像即可保存，不要求填写昵称也不发送资料 PATCH', async () => {
  const { view, http } = await setup();
  const defaultImpl = http.getMockImplementation()!;
  const originalReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as { FileReader: unknown };
  globals.FileReader = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result = 'data:image/png;base64,AAAA';
    readAsDataURL() {
      this.onload?.();
    }
  };
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [{ uri: 'file:///avatar.png', type: 'image/png', fileSize: 24 }],
  });
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  http.mockImplementation(async (url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? reply(200, { saved: true, version: 4 })
      : defaultImpl(url, init),
  );
  try {
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByLabelText('我的头像')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(view.getByText('头像已保存')).toBeTruthy());
    expect(view.queryByText('昵称不能为空')).toBeNull();
    const patches = (
      http.mock.calls as unknown as [string, RequestInit][]
    ).filter(([, options]) => options.method === 'PATCH');
    expect(patches).toHaveLength(0);
    expect(
      http.mock.calls.some(([url]) => String(url).endsWith('/users/me/avatar')),
    ).toBe(true);
  } finally {
    http.mockImplementation(defaultImpl);
    globalThis.fetch = originalFetch;
    globals.FileReader = originalReader;
  }
});

test('未修改任何资料时不发请求并提示至少修改一项', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() =>
    expect(view.getByText('请至少修改一项资料')).toBeTruthy(),
  );
  expect(patchCalls(http)).toHaveLength(0);
});

test('短信功能关闭时个人信息不提供绑号入口，仍可保存资料', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByRole('button', { name: '保存资料' })).toBeTruthy());
  expect(view.queryByRole('button', { name: '发送验证码' })).toBeNull();
  expect(view.queryByRole('button', { name: '手机号与安全' })).toBeNull();
  await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(patchCalls(http)).toHaveLength(1));
});

test('设置弹层退出需二次确认，清理期间显示校园插画，完成后回到登录页', async () => {
  const clear = jest.fn(async () => {});
  const { view, manager } = await setup(false, clear);
  await fireEvent.press(view.getByRole('button', { name: '设置' }));
  await waitFor(() => expect(view.getByText('设置')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '退出登录' }));
  await waitFor(() =>
    expect(view.getByText('确定退出登录吗？退出后需要重新登录。')).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(view.getByRole('button', { name: '修改密码' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '退出登录' }));
  await waitFor(() =>
    expect(view.getByText('确定退出登录吗？退出后需要重新登录。')).toBeTruthy(),
  );
  let finish!: () => void;
  clear.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await fireEvent.press(view.getByRole('button', { name: '退出登录' }));
  const splash = await view.findByRole('progressbar', { name: '正在退出登录' });
  expect(within(splash).getByTestId('campus-splash-art', { includeHiddenElements: true }).props.source).toEqual(campusTile);
  expect(view.queryByText('确认登录状态')).toBeNull();
  expect(view.queryByRole('button', { name: '登录' })).toBeNull();
  expect(() => manager.scope()).toThrow();
  await waitFor(() => expect(finish).toBeDefined());
  await act(() => finish());
  await waitFor(() => expect(view.getByRole('button', { name: '登录' })).toBeTruthy());
});

test('退出清理失败时结束插画并保留退出重试入口', async () => {
  const clear = jest.fn(async () => {});
  const { view, manager } = await setup(false, clear);
  clear.mockRejectedValueOnce(new Error('test cleanup failure'));
  await act(() => manager.logout());
  expect(view.queryByRole('progressbar', { name: '正在退出登录' })).toBeNull();
  expect(view.getByRole('button', { name: '退出本机账户' })).toBeTruthy();
  expect(view.queryByRole('button', { name: '登录' })).toBeNull();
});

test('预算设置弹层真实保存并回显（详细场景见 HomeBudget.test.tsx）', async () => {
  const { view, http } = await setup();
  await waitFor(() => expect(view.getByRole('button', { name: '设置预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '200');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('本月预算已设为 ¥200.00')).toBeTruthy());
  const puts = (http.mock.calls as unknown as [string, RequestInit][]).filter(
    ([, init]) => init?.method === 'PUT',
  );
  expect(puts).toHaveLength(1);
  expect(JSON.parse(puts[0][1].body as string)).toMatchObject({
    period: 'month',
    amount: '200',
    expectedVersion: 0,
  });
});

test('注册页联系方式与验证码留空仍能真实建号并回到登录页带入账号', async () => {
  const { view, http } = await setup(true);
  await fireEvent.press(view.getByRole('button', { name: '注册新账号' }));
  await waitFor(() => expect(view.getByRole('button', { name: '验证并注册' })).toBeTruthy());
  expect(view.getByLabelText('手机号')).toBeTruthy();
  expect(view.getByLabelText('验证码')).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('账号'), 'Student_7');
  await fireEvent.changeText(view.getByLabelText('密码'), 'Z7!kP2');
  await fireEvent.changeText(view.getByLabelText('确认密码'), 'Z7!kP2');
  await fireEvent.press(view.getByRole('button', { name: '验证并注册' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  const request = (http.mock.calls as unknown as [string, RequestInit][]).find(
    ([url]) => url.endsWith('/auth/dev-registration'),
  );
  expect(request).toBeTruthy();
  expect(JSON.parse(request![1].body as string)).toEqual({
    account: 'student_7',
    password: 'Z7!kP2',
  });
  expect(view.getByLabelText('账号').props.value).toBe('student_7');
});

test('资料版本冲突保留草稿，确认服务端内容后用新请求身份保存', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '我的草稿');
  http.mockImplementationOnce(async () => reply(409, 'HTTP_ERROR'));
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText(/资料版本已改变/)).toBeTruthy());
  expect(view.getByLabelText('昵称').props.value).toBe('我的草稿');
  expect(view.getByRole('button', { name: '更新资料' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '更新资料' }));
  expect(view.getByLabelText('昵称').props.value).toBe('');
  await fireEvent.changeText(view.getByLabelText('昵称'), '我的草稿');
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText('我的草稿')).toBeTruthy());
  const requests = patchCalls(http);
  expect(requests).toHaveLength(2);
  expect((requests[0][1].headers as Headers).get('Idempotency-Key')).not.toBe(
    (requests[1][1].headers as Headers).get('Idempotency-Key'),
  );
});

test('幂等冲突保持原请求身份并提示结果未知', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '青禾同学');
  http.mockImplementationOnce(async () => reply(409, 'IDEMPOTENCY_CONFLICT'));
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText(/原操作结果尚未确认/)).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText('青禾同学')).toBeTruthy());
  const requests = patchCalls(http);
  expect(requests).toHaveLength(2);
  expect((requests[0][1].headers as Headers).get('Idempotency-Key')).toBe(
    (requests[1][1].headers as Headers).get('Idempotency-Key'),
  );
});

test('保存回执未确认时不关闭弹层、不提示成功', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
  http.mockImplementationOnce(async () => reply(200, { saved: false, version: 9 }));
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText(/资料保存结果尚未确认/)).toBeTruthy());
  expect(view.queryByText('个人资料已保存')).toBeNull();
  expect(view.getByRole('button', { name: '保存资料' })).toBeTruthy();
});

test('资料已保存但头像失败时分别反馈并保留重试入口', async () => {
  const { view } = await setup();
  const originalReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as { FileReader: unknown };
  globals.FileReader = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result = 'data:image/jpeg;base64,AAAA';
    readAsDataURL() {
      this.onload?.();
    }
  };
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [{ uri: 'file:///picked.jpg', type: 'image/jpeg', fileSize: 24 }],
  });
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  try {
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByLabelText('我的头像')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(view.getByText(/资料已保存，头像保存结果未知/)).toBeTruthy(),
    );
    expect(view.getByRole('button', { name: '重试上传头像' })).toBeTruthy();
    expect(view.queryByText('个人资料已保存')).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    globals.FileReader = originalReader;
  }
});

test('弹层在保存中禁止遮罩关闭', async () => {
  const onClose = jest.fn();
  const view = await render(
    <Sheet visible title="测试" onClose={onClose} closable={false}>
      <Text>弹层内容</Text>
    </Sheet>,
  );
  const backdrop = view.getByLabelText('关闭弹层');
  expect(backdrop.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(backdrop);
  expect(onClose).not.toHaveBeenCalled();
});

test('选图清理失败仍释放锁，保存资料不静默失效', async () => {
  const { view, http } = await setup();
  (NativeModules.PrivateImages.clearPicker as jest.Mock).mockRejectedValueOnce(
    new Error('cleanup failed'),
  );
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
  await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
  await waitFor(() =>
    expect(NativeModules.PrivateImages.clearPicker).toHaveBeenCalled(),
  );
  expect(launchImageLibrary).toHaveBeenCalled();
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(patchCalls(http)).toHaveLength(1));
});

test('版本冲突后重新读取失败时保留原请求身份', async () => {
  const { view, http } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
  await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('昵称'), '青禾同学');
  http.mockImplementationOnce(async () => reply(409, 'HTTP_ERROR'));
  http.mockImplementationOnce(async () => reply(503, 'SERVICE_UNAVAILABLE'));
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(view.getByText(/重新读取失败/)).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(patchCalls(http)).toHaveLength(2));
  const requests = patchCalls(http);
  expect((requests[0][1].headers as Headers).get('Idempotency-Key')).toBe(
    (requests[1][1].headers as Headers).get('Idempotency-Key'),
  );
});

test('头像上传成功后发出 PUT 并关闭弹层', async () => {
  const { view, http } = await setup();
  const defaultImpl = http.getMockImplementation()!;
  const originalReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as { FileReader: unknown };
  globals.FileReader = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result = 'data:image/jpeg;base64,AAAA';
    readAsDataURL() {
      this.onload?.();
    }
  };
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [{ uri: 'file:///picked.jpg', type: 'image/jpeg', fileSize: 24 }],
  });
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  http.mockImplementation(async (url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? reply(200, { saved: true, version: 4 })
      : defaultImpl(url, init),
  );
  try {
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByLabelText('我的头像')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(view.getByText('个人资料已保存')).toBeTruthy());
    expect(view.queryByText('账号：student')).toBeNull();
    const puts = (http.mock.calls as unknown as [string, RequestInit][]).filter(
      ([, init]) => init.method === 'PUT',
    );
    expect(puts).toHaveLength(1);
    expect((puts[0][1].headers as Headers).get('X-Profile-Version')).toBe('4');
  } finally {
    http.mockImplementation(defaultImpl);
    globalThis.fetch = originalFetch;
    globals.FileReader = originalReader;
  }
});

test('选到新图会撤销旧头像的重试入口', async () => {
  const { view } = await setup();
  const originalReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as { FileReader: unknown };
  globals.FileReader = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result = 'data:image/jpeg;base64,AAAA';
    readAsDataURL() {
      this.onload?.();
    }
  };
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  (launchImageLibrary as jest.Mock).mockReset();
  (launchImageLibrary as jest.Mock).mockResolvedValue({ didCancel: true });
  (launchImageLibrary as jest.Mock)
    .mockResolvedValueOnce({
      assets: [{ uri: 'file:///a.jpg', type: 'image/jpeg', fileSize: 24 }],
    })
    .mockResolvedValueOnce({
      assets: [{ uri: 'file:///b.jpg', type: 'image/jpeg', fileSize: 24 }],
    });
  try {
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByLabelText('我的头像')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(view.getByText(/头像保存结果未知/)).toBeTruthy(),
    );
    expect(view.getByLabelText('重试上传头像')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() =>
      expect(view.queryByLabelText('重试上传头像')).toBeNull(),
    );
  } finally {
    globalThis.fetch = originalFetch;
    globals.FileReader = originalReader;
  }
});

test('取消选图保留头像结果未知状态与原键重试入口', async () => {
  const { view } = await setup();
  const originalReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const globals = globalThis as unknown as { FileReader: unknown };
  globals.FileReader = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    result = 'data:image/jpeg;base64,AAAA';
    readAsDataURL() {
      this.onload?.();
    }
  };
  globalThis.fetch = jest.fn(async () => ({
    blob: async () => ({ size: 24 }),
  })) as unknown as typeof fetch;
  (launchImageLibrary as jest.Mock).mockReset();
  (launchImageLibrary as jest.Mock).mockResolvedValue({ didCancel: true });
  (launchImageLibrary as jest.Mock).mockResolvedValueOnce({
    assets: [{ uri: 'file:///a.jpg', type: 'image/jpeg', fileSize: 24 }],
  });
  try {
    await fireEvent.press(view.getByRole('button', { name: '编辑个人资料' }));
    await waitFor(() => expect(view.getByLabelText('昵称')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('昵称'), '小林');
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() => expect(view.getByLabelText('我的头像')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(view.getByText(/头像保存结果未知/)).toBeTruthy(),
    );
    await fireEvent.press(view.getByRole('button', { name: '上传头像' }));
    await waitFor(() =>
      expect(launchImageLibrary).toHaveBeenCalledTimes(2),
    );
    expect(view.getByText(/头像保存结果未知/)).toBeTruthy();
    expect(view.getByLabelText('重试上传头像')).toBeTruthy();
  } finally {
    globalThis.fetch = originalFetch;
    globals.FileReader = originalReader;
  }
});

it('从首页打开导入页时复用校园地图，返回仍能从任务入口记账', async () => {
  const { view } = await setup();
  const mapFrame = (includeHiddenElements = false) => view.getByTestId('campus-map-frame', { includeHiddenElements });
  const layout = mapFrame().props.style;
  await fireEvent.press(view.getByRole('button', { name: '导入' }));
  expect(view.queryByTestId('campus-map-frame')).toBeNull();
  expect(mapFrame(true).props.style).toBe(layout);
  expect(await view.findByRole('header', { name: '导入账单' })).toBeTruthy();
  expect(view.getByRole('button', { name: '选择微信账单' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  await fireEvent.press(await view.findByRole('button', { name: '记一笔账' }));
  expect(view.getByRole('button', { name: '保存' })).toBeTruthy();
});

test('弹层底部安全区按 useSafeAreaInsets 动态取值，不再写死 48dp', async () => {
  const renderWithBottom = (bottom: number) =>
    render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 44, bottom, left: 0, right: 0 },
        }}
      >
        <Sheet visible title="安全区测试" onClose={jest.fn()}>
          <Text>内容</Text>
        </Sheet>
      </SafeAreaProvider>,
    );

  const threeButton = await renderWithBottom(48);
  expect(threeButton.getByTestId('sheet-bottom-safe-area')).toHaveStyle({ minHeight: 48 });

  const gesture = await renderWithBottom(24);
  expect(gesture.getByTestId('sheet-bottom-safe-area')).toHaveStyle({ minHeight: 24 });

  const zero = await renderWithBottom(0);
  expect(zero.getByTestId('sheet-bottom-safe-area')).toHaveStyle({ minHeight: 0 });
});

test('设置页删除两处不必要提示文案并保留对应功能入口', async () => {
  const mode = jest.spyOn(phoneAuth, 'phoneAuthEnabled').mockReturnValue(true);
  try {
    const { view } = await setup();
    await fireEvent.press(view.getByRole('button', { name: '设置' }));
    await waitFor(() => expect(view.getByRole('header', { name: '设置' })).toBeTruthy());
    expect(view.queryByText('绑定、更换手机号或修改密码')).toBeNull();
    expect(view.queryByText('登记未来要花的钱，计入对应月份预算')).toBeNull();
    expect(view.getByRole('button', { name: '手机号与安全' })).toBeTruthy();
    expect(view.getByRole('button', { name: '计划支出' })).toBeTruthy();
  } finally {
    mode.mockRestore();
  }
});
