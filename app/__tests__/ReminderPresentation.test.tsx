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
  const storage = new Map<string, Keychain.UserCredentials>();
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => storage.get(options?.service ?? '') ?? false);
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (username, password, options) => {
    const service = options?.service ?? '';
    const storageType = Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH;
    storage.set(service, { service, username, password, storage: storageType });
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
  const screen = await render(<HomeAppearanceProvider loadPreference={false}>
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

test('切到后台不等同于关闭，回前台可恢复；关闭提交分组和北京时间日期', async () => {
  let groups = [subscription];
  mockGet.mockImplementation(async () => ({ groups }));
  mockPut.mockImplementation(async () => { groups = []; });
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await act(() => changeState('background'));
  expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull();
  expect(mockPut).not.toHaveBeenCalled();
  await act(() => changeState('active'));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '关闭' }));
  expect(mockPut).toHaveBeenCalledWith(
    '/reminders/groups/subscription/deferral', { businessDay: reminderBusinessDate() }, expect.anything(),
  );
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

test('断网仍可关闭，同账号重启后仍隐藏该组并尝试同步', async () => {
  mockGet.mockResolvedValue({ groups: [subscription] });
  mockPut.mockRejectedValue(new Error('offline'));
  const screen = await render(view(true));
  await screen.findByRole('header', { name: '订阅续费' });
  await fireEvent.press(screen.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('header', { name: '订阅续费' })).toBeNull());
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  await screen.unmount();
  mockPut.mockResolvedValue(undefined);
  const reopened = await render(view(true));
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
  expect(reopened.queryByRole('header', { name: '订阅续费' })).toBeNull();
  mockUserId = 'owner-b';
  await reopened.rerender(view(true));
  await reopened.findByRole('header', { name: '订阅续费' });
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
  // 重读失败后浮层保留，展示错误与「重试读取」入口。
  await screen.findByRole('alert', { name: '队列刷新失败，请重试读取。' });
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
