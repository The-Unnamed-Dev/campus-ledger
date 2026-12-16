import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { plannedBusinessToday } from '../src/planned-expenses/plannedExpenseApi';
import { PlannedExpenseScreen } from '../src/planned-expenses/PlannedExpenseScreen';

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => true,
}));

it('从日期选择器选择计划日并用完整日期保存', async () => {
  const client = {
    get: jest.fn(async () => ({ items: [] })),
    post: jest.fn(async () => ({})),
  };
  const snapshot = { status: 'authenticated' as const, userId: 'alice', pending: 0 };
  const manager = {
    scope: () => ({ client, signal: new AbortController().signal, current: () => true }),
    restore: jest.fn(async () => undefined),
    subscribe: () => () => undefined,
    snapshot: () => snapshot,
  } as unknown as SessionManager;
  const screen = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <PlannedExpenseScreen />
      </SessionProvider>
    </SafeAreaProvider>,
  );

  await waitFor(() => expect(client.get).toHaveBeenCalled());
  await fireEvent.press(screen.getByRole('button', { name: '新增计划支出' }));
  expect((await screen.findByLabelText('计划日期')).props.editable).toBe(false);
  await fireEvent.press(screen.getByRole('button', { name: '选择计划日期' }));

  const month = plannedBusinessToday().slice(0, 7);
  const chosen = `${month}-02`;
  const dateLabel = new RegExp(`^${Number(month.slice(0, 4))}年${Number(month.slice(5))}月2日`);
  await fireEvent.press(await screen.findByRole('button', { name: dateLabel }));
  expect((await screen.findByLabelText('计划日期')).props.value).toBe(chosen);

  await fireEvent.changeText(screen.getByLabelText('名称'), '房租');
  await fireEvent.changeText(screen.getByLabelText('预计金额'), '299.00');
  await fireEvent.press(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(client.post).toHaveBeenCalledWith(
    '/planned-expenses', expect.objectContaining({ plannedOn: chosen }), expect.anything(),
  ));
});
