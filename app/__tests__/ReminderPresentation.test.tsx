import React from 'react';
import { AppState, Pressable, type AppStateStatus } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import * as Keychain from 'react-native-keychain';
import type { ApiClient } from '../src/api/client';
import { ApiError } from '../src/api/client';
import { ReminderPresentation } from '../src/reminders/ReminderPresentation';
import { HomeAppearanceProvider, useHomeAppearance } from '../src/theme/homeAppearance';
import { lightHomeColors } from '../src/theme/homeColors';
import { colors } from '../src/theme/tokens';
import { useReminderGate } from '../src/reminders/presentationGate';
import {
  confirmReminders, MAX_CONFIRMATION_ITEMS, reminderBusinessDate, type PendingReminderGroup,
} from '../src/reminders/reminderApi';

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockScope = jest.fn();
const mockManager = { scope: mockScope };
let mockUserId = 'owner-a';
let keychainStorage: Map<string, Keychain.UserCredentials>;

jest.mock('../src/auth/context', () => ({
  useSession: () => ({ manager: mockManager, state: { status: 'authenticated', userId: mockUserId } }),
}));

const week = { group: 'week_budget', items: [{ id: 'a', title: '本周达到 80%', detail: '11 月 23 日至 29 日' }] } as const;
const month = { group: 'month_budget', items: [{ id: 'b', title: '本月达到 100%', detail: '11 月预算' }] } as const;
const subscription: PendingReminderGroup = {
  group: 'subscription',
  items: [
    { id: 'c', title: '音乐会员', detail: '¥15.00 · 11 月 26 日' },
    { id: 'd', title: '云盘会员', detail: '¥8.00 · 11 月 28 日' },
  ],
};

function Gates({ home, overlay }: { home: boolean; overlay: boolean }) {
  useReminderGate('home', home);
  useReminderGate('overlay', overlay);
  return null;
}

function view(home: boolean, overlay = false) {
  return (
    <SafeAreaProvider>
      <ReminderPresentation><Gates home={home} overlay={overlay} /></ReminderPresentation>
    </SafeAreaProvider>
  );
}

let changeState: (next: AppStateStatus) => void;
const originalAppState = AppState.currentState;

beforeEach(() => {
  mockUserId = 'owner-a';
  mockGet.mockReset();
  mockPost.mockReset().mockResolvedValue({ evaluated: true });
  mockPut.mockReset();
  mockScope.mockReset().mockImplementation(() => ({
    client: { get: mockGet, post: mockPost, put: mockPut },
    signal: new AbortController().signal,
    current: () => true,
  }));
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    changeState = (next) => {
      AppState.currentState = next;
      (listener as (state: AppStateStatus) => void)(next);
    };
    return { remove: jest.fn() };
  });
  keychainStorage = new Map<string, Keychain.UserCredentials>();
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => keychainStorage.get(options?.service ?? '') ?? false);
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (username, password, options) => {
    const service = options?.service ?? '';
    const storageType = Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH;
    keychainStorage.set(service, { service, username, password, storage: storageType });
    return { service, storage: storageType };
  });
});

afterEach(() => {
  AppState.currentState = originalAppState;
  jest.restoreAllMocks();
});

test('记账面板退出后展示周预算，再独立展示月预算', async () => {
  let groups = [week, month];
  mockGet.mockImplementation(async () => ({ groups }));
  mockPut.mockImplementation(async () => { groups = [month]; });
  const screen = await render(view(true, true));
  expect(screen.queryByRole('header', { name: '周预算预警' })).toBeNull();
  await screen.rerender(view(true));
  await fireEvent.press(await screen.findByRole('button', { name: '确认' }));
  expect(mockPut).toHaveBeenCalledWith('/reminders/groups/week_budget/confirmation', { ids: ['a'] }, expect.anything());
  await screen.findByRole('header', { name: '月预算预警' });
});

test('全局月预算提醒随首页切换明暗主题', async () => {
  function SwitchTheme() {
    const { selectAppearance } = useHomeAppearance();
    return <Pressable accessibilityRole="button" accessibilityLabel="切换首页暗色"
      accessibilityHint="将首页和提醒改为暗色主题" onPress={() => selectAppearance('dark')} />;
  }
  mockGet.mockResolvedValue({ groups: [month] });
  const screen = await render(<HomeAppearanceProvider>
    <SwitchTheme />
    {view(true)}
  </HomeAppearanceProvider>);
  const title = await screen.findByRole('header', { name: '月预算预警' });
  const item = screen.getByText('本月达到 100%');
  expect(title).toHaveStyle({ color: lightHomeColors.text });
  expect(item).toHaveStyle({ color: lightHomeColors.text });
  await fireEvent.press(screen.getByRole('button', { name: '切换首页暗色' }));
  expect(title).toHaveStyle({ color: colors.text });
  expect(item).toHaveStyle({ color: colors.text });
  expect(mockPut).not.toHaveBeenCalled();
});

test('离开首页时跳过预算，但同类续费仍一次展示和确认', async () => {
  let groups = [week, subscription];
  mockGet.mockImplementation(async () => ({ groups }));
  mockPut.mockImplementation(async () => { groups = [week]; });
  const screen = await render(view(false));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(screen.getByText('音乐会员')).toBeTruthy();
  expect(screen.getByText('云盘会员')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: '确认' }));
  expect(mockPut).toHaveBeenCalledWith('/reminders/groups/subscription/confirmation', { ids: ['c', 'd'] }, expect.anything());
  await waitFor(() => expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull());
  expect(screen.queryByRole('header', { name: '周预算预警' })).toBeNull();
});

test('切到后台不等同于关闭，回前台可恢复；取消提交分组、北京日期与当前事件 ID', async () => {
  let groups = [subscription];
  mockGet.mockImplementation(async () => ({ groups }));
  mockPut.mockImplementation(async () => { groups = []; });
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
  await act(() => changeState('background'));
  expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull();
  expect(mockPut).not.toHaveBeenCalled();
  await act(() => changeState('active'));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(
    '/reminders/groups/subscription/deferral',
    { businessDay: reminderBusinessDate(), ids: ['c', 'd'] },
    expect.anything(),
  ));
  await waitFor(() => expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull());
});

test('确认断网时保留同一组，登录账号更换后清除旧组', async () => {
  mockGet.mockImplementation(async () => ({ groups: mockUserId === 'owner-a' ? [subscription] : [] }));
  mockPut.mockRejectedValueOnce(new Error('disconnected'));
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '确认' }));
  await screen.findByRole('alert', { name: '确认尚未同步，请重试。' });
  expect(screen.getByText('云盘会员')).toBeTruthy();
  mockUserId = 'owner-b';
  await screen.rerender(view(true));
  await waitFor(() => expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull());
});

test('断网仍可取消，同账号重启后仍隐藏原条目并同步，新建条目正常弹出且跨账号隔离', async () => {
  const newItem = { id: 'e', title: '视频会员', detail: '¥20.00 · 11 月 29 日' };
  let serverGroups: PendingReminderGroup[] = [subscription];
  mockGet.mockImplementation(async () => ({ groups: serverGroups }));
  mockPut.mockRejectedValue(new Error('offline'));
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull());
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  expect(mockPut).toHaveBeenLastCalledWith(
    '/reminders/groups/subscription/deferral',
    { businessDay: reminderBusinessDate(), ids: ['c', 'd'] },
    expect.anything(),
  );
  await screen.unmount();

  // 同账号重启后仍隐藏 c/d 并自动同步；再返回含新条目 e 的队列，验证 c/d 已过滤且仅弹出 e
  const restartedScreen = await (async () => {
    mockPut.mockResolvedValue(undefined);
    const reopened = await render(view(true));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut).toHaveBeenNthCalledWith(
      2,
      '/reminders/groups/subscription/deferral',
      { businessDay: reminderBusinessDate(), ids: ['c', 'd'] },
      expect.anything(),
    );
    return reopened;
  })();

  // 同日新建条目 e 后，即使服务端仍返回 c/d/e，也只弹出 e
  serverGroups = [{ group: 'subscription', items: [...subscription.items, newItem] }];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await restartedScreen.findByRole('header', { name: '订阅续费' });
  expect(restartedScreen.getByText('视频会员')).toBeTruthy();
  expect(restartedScreen.queryByText('音乐会员')).toBeNull();
  expect(restartedScreen.queryByText('云盘会员')).toBeNull();

  // 切换账号后不串扰，owner-b 看到完整队列
  mockUserId = 'owner-b';
  serverGroups = [subscription];
  await restartedScreen.rerender(view(true));
  await restartedScreen.findByRole('header', { name: '订阅续费' });
  expect(restartedScreen.getByText('音乐会员')).toBeTruthy();
});

test('大组一次确认分批发送，失败后重试仍使用同一批快照', async () => {
  const items = Array.from({ length: MAX_CONFIRMATION_ITEMS + 1 }, (_, index) =>
    ({ id: index.toString(16).padStart(32, '0'), title: '续费', detail: '验收条目' }));
  const group: PendingReminderGroup = { group: 'subscription', items };
  const client = { put: mockPut } as unknown as ApiClient;
  const signal = new AbortController().signal;
  mockPut.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'));
  await expect(confirmReminders(client, group, signal)).rejects.toThrow('offline');
  mockPut.mockResolvedValue(undefined);
  await confirmReminders(client, group, signal);
  const snapshots = mockPut.mock.calls.map((call) => call[1].ids);
  expect(snapshots.map((ids) => ids.length)).toEqual([500, 1, 500, 1]);
  expect([...snapshots[2], ...snapshots[3]]).toEqual(items.map(({ id }) => id));
});

test('首页可展示浮层时依次检查预算、续费与计划支出预警，再读取待确认队列', async () => {
  const order: string[] = [];
  mockPost.mockImplementation(async (path: string) => {
    order.push(path === '/reminders/budget-alerts/evaluate' ? 'budget'
      : path === '/reminders/subscription-reminders/evaluate' ? 'subscription' : 'planned');
    return { evaluated: true };
  });
  mockGet.mockImplementation(async (path: string) => {
    if (path === '/reminders/pending') order.push('pending');
    return { groups: [subscription] };
  });
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(mockPost).toHaveBeenCalledWith('/reminders/budget-alerts/evaluate', undefined, expect.anything());
  expect(mockPost).toHaveBeenCalledWith('/reminders/subscription-reminders/evaluate', undefined, expect.anything());
  expect(mockPost).toHaveBeenCalledWith('/reminders/planned-expenses/evaluate', undefined, expect.anything());
  expect(order).toEqual(['budget', 'subscription', 'planned', 'pending']);
});

test('预算检查失败时仍展示既有待确认队列', async () => {
  mockPost.mockRejectedValue(new Error('unavailable'));
  mockGet.mockResolvedValue({ groups: [subscription] });
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(screen.getByText('音乐会员')).toBeTruthy();
});

test('确认收到 404 后重读队列，重读失败时保留浮层并给重试入口', async () => {
  mockGet.mockImplementation(async (path: string) => {
    if (path === '/reminders/pending') return { groups: [subscription] };
    return { groups: [] };
  });
  const notFound = new ApiError('NOT_FOUND', 'no', 404);
  mockPut.mockRejectedValueOnce(notFound);
  // 确认后重读：第一次 pending 返回仍有该组（重读成功），这里先让重读也失败一次验证入口。
  // 用可变计数让「确认后重读」这一步抛错。
  let pendingCalls = 0;
  mockGet.mockImplementation(async (path: string) => {
    if (path !== '/reminders/pending') return { groups: [] };
    pendingCalls += 1;
    if (pendingCalls === 2) throw new Error('refresh failed');
    return { groups: [subscription] };
  });
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '确认' }));
  // 重读失败后浮层保留，展示错误与「取消」「重试读取」入口。
  await screen.findByRole('alert', { name: '队列刷新失败，请重试读取。' });
  expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
  expect(screen.getByRole('button', { name: '重试读取' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认' })).toBeNull();
  // 重试读取成功后，恢复「确认」入口。
  mockGet.mockImplementation(async (path: string) => (
    path === '/reminders/pending' ? { groups: [subscription] } : { groups: [] }
  ));
  await fireEvent.press(screen.getByRole('button', { name: '重试读取' }));
  await screen.findByRole('button', { name: '确认' });
  expect(screen.queryByRole('button', { name: '重试读取' })).toBeNull();
});

test('首页不可展示浮层时跳过预算检查，但仍评估续费与计划支出', async () => {
  mockGet.mockResolvedValue({ groups: [subscription] });
  const screen = await render(view(false));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(mockPost).not.toHaveBeenCalledWith('/reminders/budget-alerts/evaluate', undefined, expect.anything());
  expect(mockPost).toHaveBeenCalledWith('/reminders/subscription-reminders/evaluate', undefined, expect.anything());
  expect(mockPost).toHaveBeenCalledWith('/reminders/planned-expenses/evaluate', undefined, expect.anything());
});

test('北京时间午夜以 UTC 16 点为界', () => {
  expect(reminderBusinessDate(new Date('2026-11-23T15:59:59.999Z'))).toBe('2026-11-23');
  expect(reminderBusinessDate(new Date('2026-11-23T16:00:00.000Z'))).toBe('2026-11-24');
});

test('点击遮罩与 Android 返回键均按当前事件 ID 触发取消推迟', async () => {
  const planA: PendingReminderGroup = {
    group: 'planned_expense',
    items: [{ id: 'plan-a', title: '交学费', detail: '¥5000.00 · 今天' }],
  };
  const planB: PendingReminderGroup = {
    group: 'planned_expense',
    items: [{ id: 'plan-b', title: '买教材', detail: '¥120.00 · 今天' }],
  };
  let groups: PendingReminderGroup[] = [planA];
  mockGet.mockImplementation(async () => ({ groups }));
  mockPut.mockResolvedValue({ businessDay: reminderBusinessDate() });

  const screen = await render(view(true));
  await screen.findByText('交学费');
  await fireEvent.press(screen.getByRole('button', { name: '关闭弹层' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: reminderBusinessDate(), ids: ['plan-a'] },
    expect.anything(),
  ));

  groups = [planA, planB];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('买教材');
  expect(screen.queryByText('交学费')).toBeNull();
  const modals = screen.container.queryAll((node) => node.type === 'Modal');
  expect(modals).toHaveLength(1);
  await act(async () => { modals[0].props.onRequestClose(); });
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: reminderBusinessDate(), ids: ['plan-b'] },
    expect.anything(),
  ));
  expect(mockPut).toHaveBeenCalledTimes(2);
});

test('同日二次取消合并本地记录并仅增量同步新增条目 ID', async () => {
  const day = reminderBusinessDate();
  const planA = { id: 'a1', title: '计划 A', detail: '今天' };
  const planB = { id: 'b2', title: '计划 B', detail: '今天' };
  let serverItems = [planA];
  mockGet.mockImplementation(async () => ({ groups: [{ group: 'planned_expense', items: serverItems }] }));
  mockPut.mockResolvedValue({ businessDay: day });

  const screen = await render(view(true));
  await screen.findByText('计划 A');
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  expect(mockPut).toHaveBeenLastCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: day, ids: ['a1'] },
    expect.anything(),
  );

  // 同日新建 B，服务端仍返回 A 和 B，客户端仅弹出 B
  serverItems = [planA, planB];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('计划 B');
  expect(screen.queryByText('计划 A')).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
  expect(mockPut).toHaveBeenLastCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: day, ids: ['b2'] },
    expect.anything(),
  );
  const stored = keychainStorage.get('campus-ledger.reminder-deferral.owner-a.planned_expense');
  expect(JSON.parse(stored?.password ?? '{}')).toEqual({ day, ids: ['a1', 'b2'] });
});

test('确认收到 404 重读队列时仍过滤当日已取消条目', async () => {
  const planA = { id: 'a1', title: '计划 A', detail: '今天' };
  const planB = { id: 'b2', title: '计划 B', detail: '今天' };
  const planC = { id: 'c3', title: '计划 C', detail: '今天' };
  let items = [planA];
  mockGet.mockImplementation(async () => ({ groups: [{ group: 'planned_expense', items }] }));
  mockPut.mockImplementation(async (path: string) => {
    if (path.endsWith('/confirmation')) throw new ApiError('NOT_FOUND', 'no', 404);
    return { businessDay: reminderBusinessDate() };
  });

  const screen = await render(view(true));
  await screen.findByText('计划 A');
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByText('计划 A')).toBeNull());

  items = [planA, planB];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('计划 B');

  items = [planA, planC];
  await fireEvent.press(screen.getByRole('button', { name: '确认' }));
  await screen.findByText('计划 C');
  expect(screen.queryByText('计划 A')).toBeNull();
});

test('跨北京时间午夜后，前一日取消的未确认提醒恢复弹出且再次取消提交新日期', async () => {
  jest.useFakeTimers();
  try {
    jest.setSystemTime(new Date('2026-12-19T15:59:00.000Z')); // 北京时间 2026-12-19 23:59
    mockGet.mockResolvedValue({ groups: [week] });
    mockPut.mockResolvedValue({ businessDay: '2026-12-19' });

    const screen = await render(view(true));
    await screen.findByText('本周达到 80%');
    await fireEvent.press(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByText('本周达到 80%')).toBeNull());
    await waitFor(() => expect(mockPut).toHaveBeenNthCalledWith(
      1,
      '/reminders/groups/week_budget/deferral',
      { businessDay: '2026-12-19', ids: ['a'] },
      expect.anything(),
    ));

    jest.setSystemTime(new Date('2026-12-19T16:00:01.000Z')); // 北京时间 2026-12-20 00:00:01
    await act(() => changeState('background'));
    await act(() => changeState('active'));
    await screen.findByText('本周达到 80%');
    await fireEvent.press(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(mockPut).toHaveBeenNthCalledWith(
      2,
      '/reminders/groups/week_budget/deferral',
      { businessDay: '2026-12-20', ids: ['a'] },
      expect.anything(),
    ));
    const stored = keychainStorage.get('campus-ledger.reminder-deferral.owner-a.week_budget');
    expect(JSON.parse(stored?.password ?? '{}')).toEqual({ day: '2026-12-20', ids: ['a'] });
  } finally {
    jest.useRealTimers();
  }
});

test('升级前遗留的旧版纯日期 Keychain 记录被忽略，不锁死整组', async () => {
  keychainStorage.set('campus-ledger.reminder-deferral.owner-a.subscription', {
    service: 'campus-ledger.reminder-deferral.owner-a.subscription',
    username: 'business-day',
    password: reminderBusinessDate(),
    storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
  });
  mockGet.mockResolvedValue({ groups: [subscription] });

  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  expect(screen.getByText('音乐会员')).toBeTruthy();
  expect(mockPut).not.toHaveBeenCalled();
});

test('旧服务端返回 400 VALIDATION_ERROR 后停止循环上报且绝不退化为整组推迟', async () => {
  const planA = { id: 'a1', title: '计划 A', detail: '今天' };
  const planB = { id: 'b2', title: '计划 B', detail: '今天' };
  let items = [planA];
  mockGet.mockImplementation(async () => ({ groups: [{ group: 'planned_expense', items }] }));
  mockPut.mockRejectedValue(new ApiError('VALIDATION_ERROR', '提醒请求参数无效', 400));

  const screen = await render(view(true));
  await screen.findByText('计划 A');
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  expect(mockPut).toHaveBeenLastCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: reminderBusinessDate(), ids: ['a1'] },
    expect.anything(),
  );

  // 切后台再回前台，不应重复上报 a1，且新建 b2 仍正常弹出
  items = [planA, planB];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('计划 B');
  expect(screen.queryByText('计划 A')).toBeNull();
  expect(mockPut).toHaveBeenCalledTimes(1);
});

test('超过 500 条分批推迟中途失败后，下次仅重试未成功的批次', async () => {
  const ids = Array.from({ length: MAX_CONFIRMATION_ITEMS + 1 }, (_, index) =>
    index.toString(16).padStart(32, '0'));
  const bigGroup: PendingReminderGroup = {
    group: 'subscription',
    items: ids.map((id) => ({ id, title: `条目-${id.slice(-3)}`, detail: '今天' })),
  };
  mockGet.mockResolvedValue({ groups: [bigGroup] });
  mockPut
    .mockResolvedValueOnce({ businessDay: reminderBusinessDate() })
    .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', 'busy', 503))
    .mockResolvedValueOnce({ businessDay: reminderBusinessDate() });

  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
  expect(mockPut.mock.calls[0][1].ids).toEqual(ids.slice(0, 500));
  expect(mockPut.mock.calls[1][1].ids).toEqual([ids[500]]);

  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(3));
  expect(mockPut.mock.calls[2][1].ids).toEqual([ids[500]]);
});

test('超过 500 条分批推迟第 1 批成功、第 2 批 400 时保留已成功状态并停止循环上报', async () => {
  const day = reminderBusinessDate();
  const ids = Array.from({ length: MAX_CONFIRMATION_ITEMS + 1 }, (_, index) =>
    index.toString(16).padStart(32, '0'));
  const newItem = { id: 'f'.repeat(32), title: '新订阅', detail: '今天' };
  let items = ids.map((id) => ({ id, title: `条目-${id.slice(-3)}`, detail: '今天' }));
  mockGet.mockImplementation(async () => ({ groups: [{ group: 'subscription', items }] }));
  mockPut
    .mockResolvedValueOnce({ businessDay: day })
    .mockRejectedValueOnce(new ApiError('VALIDATION_ERROR', 'invalid', 400));

  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
  expect(mockPut.mock.calls[0][1].ids).toEqual(ids.slice(0, 500));
  expect(mockPut.mock.calls[1][1].ids).toEqual([ids[500]]);

  items = [...items, newItem];
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('新订阅');
  expect(screen.queryByText('条目-000')).toBeNull();
  expect(screen.queryByText(`条目-${ids[500].slice(-3)}`)).toBeNull();
  expect(mockPut).toHaveBeenCalledTimes(2);
});

test('reloadFailed 状态下切后台再回前台时重置重试态并恢复确认按钮', async () => {
  let pendingCalls = 0;
  mockGet.mockImplementation(async (path: string) => {
    if (path !== '/reminders/pending') return { groups: [] };
    pendingCalls += 1;
    if (pendingCalls === 2) throw new Error('refresh failed');
    return { groups: [subscription] };
  });
  mockPut.mockRejectedValueOnce(new ApiError('NOT_FOUND', 'no', 404));

  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '确认' }));
  await screen.findByRole('button', { name: '重试读取' });

  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByRole('button', { name: '确认' });
  expect(screen.queryByRole('button', { name: '重试读取' })).toBeNull();
});

test('启动读 Keychain 瞬时失败后再次取消会合并并回写内存中的既有当日 ID', async () => {
  const day = reminderBusinessDate();
  const planA = { id: 'a1', title: '计划 A', detail: '今天' };
  const planB = { id: 'b2', title: '计划 B', detail: '今天' };
  keychainStorage.set('campus-ledger.reminder-deferral.owner-a.planned_expense', {
    service: 'campus-ledger.reminder-deferral.owner-a.planned_expense',
    username: 'business-day',
    password: JSON.stringify({ day, ids: ['a1'] }),
    storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
  });
  const originalGet = jest.mocked(Keychain.getGenericPassword).getMockImplementation()!;
  let failedOnce = false;
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
    if (!failedOnce && options?.service === 'campus-ledger.reminder-deferral.owner-a.planned_expense') {
      failedOnce = true;
      throw new Error('transient read error');
    }
    return originalGet(options);
  });

  mockGet.mockResolvedValue({ groups: [{ group: 'planned_expense', items: [planB] }] });
  mockPut.mockResolvedValue({ businessDay: day });

  const screen = await render(view(true));
  await screen.findByText('计划 B');
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  expect(mockPut).toHaveBeenCalledWith(
    '/reminders/groups/planned_expense/deferral',
    { businessDay: day, ids: ['b2', 'a1'] },
    expect.anything(),
  );

  // 随后服务端返回 A、B 与未取消的哨兵条目 C，等 C 真实渲染后再断言 A 和 B 已被过滤
  const planC = { id: 'c3', title: '计划 C', detail: '今天' };
  mockGet.mockImplementation(async (path: string) => (
    path === '/reminders/pending'
      ? { groups: [{ group: 'planned_expense', items: [planA, planB, planC] }] }
      : { groups: [] }
  ));
  await act(() => changeState('background'));
  await act(() => changeState('active'));
  await screen.findByText('计划 C');
  expect(screen.queryByText('计划 A')).toBeNull();
  expect(screen.queryByText('计划 B')).toBeNull();
});
