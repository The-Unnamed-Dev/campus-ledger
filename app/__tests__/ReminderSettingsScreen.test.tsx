import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { notificationStatus, sendTestNotification } from '../src/reminders/androidNotification';
import { ReminderSettingsScreen } from '../src/reminders/ReminderSettingsScreen';

jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../src/reminders/ReminderPresentation', () => ({ useReminderAppActive: () => true }));
jest.mock('../src/reminders/androidNotification', () => ({
  notificationStatus: jest.fn(),
  sendTestNotification: jest.fn(),
}));
jest.mock('../src/auth/context', () => {
  const manager = {
    scope: () => ({
      signal: new AbortController().signal,
      current: () => true,
      client: {
        get: async () => ({
          dailyLedgerEnabled: true, budgetEnabled: true, subscriptionEnabled: true,
          plannedExpenseEnabled: true, customBudgetPercent: null, version: 1,
        }),
      },
    }),
  };
  return { useSession: () => ({ manager, state: { status: 'authenticated', userId: 'alice' } }) };
});

async function settings() {
  const screen = await render(<SafeAreaProvider><ReminderSettingsScreen /></SafeAreaProvider>);
  expect(await screen.findByRole('button', { name: '系统通知设置' })).toBeEnabled();
  return screen;
}

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

it.each(['ready', 'permission_required'] as const)('生产环境通知状态为 %s 时移除测试按钮，保留正常设置', async status => {
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  jest.mocked(notificationStatus).mockResolvedValue(status);
  const screen = await settings();
  expect(screen.queryByRole('button', { name: '发送测试通知' })).toBeNull();
  expect(screen.getByRole('button', { name: '保存提醒设置' })).toBeEnabled();
  if (status === 'permission_required') {
    expect(screen.getByRole('button', { name: '允许通知' })).toBeEnabled();
  }
  expect(sendTestNotification).not.toHaveBeenCalled();
});

it('关闭开发模式后即使在测试环境也不显示测试按钮', async () => {
  const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
  jest.replaceProperty(runtime, '__DEV__', false);
  jest.mocked(notificationStatus).mockResolvedValue('ready');
  const screen = await settings();
  expect(screen.queryByRole('button', { name: '发送测试通知' })).toBeNull();
});

it('开发模式下仍能手动发送测试通知', async () => {
  jest.mocked(notificationStatus).mockResolvedValue('ready');
  const screen = await settings();
  await fireEvent.press(screen.getByRole('button', { name: '发送测试通知' }));
  expect(sendTestNotification).toHaveBeenCalledTimes(1);
});
