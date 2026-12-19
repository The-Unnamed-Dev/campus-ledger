import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ApiError } from '../src/api/client';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { PlannedExpenseScreen } from '../src/planned-expenses/PlannedExpenseScreen';
import { plannedBusinessToday } from '../src/planned-expenses/plannedExpenseApi';
import { SubscriptionScreen } from '../src/subscriptions/SubscriptionScreen';

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => true,
}));
jest.mock('../src/auth/operations', () => ({ requestId: () => 'c'.repeat(48) }));

const scenarios = [
  { status: 'enabled', explanation: /从订阅列表移除并停止后续提醒.*无法恢复/, original: '停止提醒' },
  { status: 'disabled', explanation: /从订阅列表移除，移除后无法恢复/, original: '恢复提醒' },
  { status: 'planned', explanation: /释放.*预算占用并停止提醒.*无法恢复/, original: '取消计划' },
  { status: 'canceled', explanation: /从计划列表移除，移除后无法恢复/, original: undefined },
  { status: 'converted', explanation: /仅从计划列表移除，不影响账本中已入账的实际支出.*无法恢复/, original: undefined },
];

async function setup(status: string) {
  const sub = status === 'enabled' || status === 'disabled';
  const path = sub ? '/subscriptions' : '/planned-expenses';
  const removeLabel = sub ? '移除订阅' : '移除计划';
  const common = { id: 'a'.repeat(32), version: 7, name: '音乐会员', amount: '18.00', note: null };
  const item = sub
    ? { ...common, enabled: status === 'enabled', cycle: 'monthly', nextRenewalOn: plannedBusinessToday(), leadDays: 3 }
    : { ...common, status, plannedOn: plannedBusinessToday() };
  const client = {
    get: jest.fn().mockResolvedValueOnce({ items: [item] }).mockResolvedValue({ items: [] }),
    post: jest.fn().mockResolvedValue({ deleted: true, version: 8 }),
    delete: jest.fn(),
  };
  const snapshot = { status: 'authenticated', userId: 'alice', pending: 0 };
  const signal = new AbortController().signal;
  const current = jest.fn(() => true);
  const manager = {
    scope: () => ({ client, signal, current }),
    restore: jest.fn(), subscribe: () => () => undefined, snapshot: () => snapshot,
  } as unknown as SessionManager;
  const screen = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        {sub ? <SubscriptionScreen /> : <PlannedExpenseScreen />}
      </SessionProvider>
    </SafeAreaProvider>,
  );
  const press = async (name: string | RegExp) => fireEvent.press(await screen.findByRole('button', { name }));
  await press(/^音乐会员，/);
  return { screen, client, item, current, path, press, removeLabel, signal };
}

it.each(scenarios)('$status 移除需再次确认，保留不提交，移除只带原版本并刷新', async ({
  status, original, explanation,
}) => {
  const { screen, client, item, path, press, removeLabel, signal } = await setup(status);
  if (original) expect(screen.getByRole('button', { name: original })).toBeEnabled();
  else expect(screen.queryByRole('button', { name: '转为实际支出' })).toBeNull();
  if (status === 'planned') {
    expect(screen.queryByText(/转为实际支出后，账本按计划日|转为实际支出会用当前金额|取消后仍可从这里恢复/)).toBeNull();
    await fireEvent.changeText(screen.getByLabelText('名称'), '未保存的草稿');
  }
  await press(removeLabel);
  expect(screen.getByRole('header', { name: '是否移除「音乐会员」？' })).toBeOnTheScreen();
  expect(screen.getByText(explanation)).toBeOnTheScreen();
  await press('保留');
  expect(client.post).not.toHaveBeenCalled();
  if (status === 'planned') expect(screen.getByLabelText('名称').props.value).toBe('未保存的草稿');
  await press(removeLabel);
  await press('确认移除');
  expect(client.post).toHaveBeenCalledWith(`${path}/${item.id}/delete`, { version: 7 }, { signal, expectedStatus: 200 });
  expect(client.delete).not.toHaveBeenCalled();
  expect(client.get).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: /^音乐会员，/ })).toBeNull();
  expect(screen.getByText(/^已移除/)).toBeOnTheScreen();
});

it.each(['enabled', 'planned'])('%s 断网、503 后保留确认与原版本，提交中不能关闭或重入', async status => {
  const { screen, client, press, removeLabel } = await setup(status);
  let finish!: (value: unknown) => void;
  client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', '断网'))
    .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', '服务不可用', 503))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await press(removeLabel);
  for (let attempt = 0; attempt < 2; attempt++) {
    await press('确认移除');
    expect(screen.getByRole('alert', { name: /移除结果尚未确认/ })).toBeOnTheScreen();
    expect(client.get).toHaveBeenCalledTimes(1);
  }
  await press('确认移除');
  for (const name of ['确认移除', '返回列表', '关闭弹层']) {
    expect(screen.getByRole('button', { name })).toBeDisabled();
    await press(name);
  }
  expect(client.post).toHaveBeenCalledTimes(3);
  expect(client.post.mock.calls[1]).toEqual(client.post.mock.calls[0]);
  expect(client.post.mock.calls[2]).toEqual(client.post.mock.calls[0]);
  await act(async () => finish({ deleted: true, version: 8 }));
  expect(screen.getByText(/^已移除/)).toBeOnTheScreen();
});

it.each([
  ['enabled', 409, /版本冲突/], ['disabled', 404, /记录不存在或当前服务尚不支持移除/],
  ['planned', 409, /版本冲突/], ['converted', 404, /记录不存在或当前服务尚不支持移除/],
] as const)('%s 遇到 %i 提示并重读，不自动用新版本移除', async (status, code, message) => {
  const { screen, client, item, removeLabel, press } = await setup(status);
  client.post.mockRejectedValueOnce(new ApiError(code === 404 ? 'UNEXPECTED_ERROR_FORMAT' : 'CONFLICT', '', code));
  client.get.mockResolvedValueOnce({ items: [{ ...item, name: '新名称', version: 8 }] });
  await press(removeLabel);
  await press('确认移除');
  expect(screen.getByRole('alert', { name: message })).toBeOnTheScreen();
  expect(screen.queryByText(/^已移除/)).toBeNull();
  expect(screen.getByRole('button', { name: /^新名称，/ })).toBeEnabled();
  expect(client.post).toHaveBeenCalledTimes(1);
});

it('成功后刷新失败不恢复已移除计划，跨页变更只计入一次', async () => {
  const { screen, client, item, press, removeLabel } = await setup('planned');
  const other = { ...item, id: 'b'.repeat(32), name: '第一页' };
  client.get.mockRejectedValueOnce(new Error('离线'))
    .mockResolvedValueOnce({ items: [other], nextCursor: 'abc+def' })
    .mockResolvedValueOnce({ items: [{ ...other, version: 8, name: '第二页' }], nextCursor: null });
  await press(removeLabel);
  await press('确认移除');
  expect(screen.queryByRole('button', { name: /^音乐会员，/ })).toBeNull();
  expect(screen.getByText('¥0.00')).toBeOnTheScreen();
  await press('重试');
  expect(client.get).toHaveBeenLastCalledWith('/planned-expenses?cursor=abc%2Bdef', expect.anything());
  expect(screen.getByRole('button', { name: /^第二页，/ })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /^第一页，/ })).toBeNull();
  expect(screen.getByText('¥18.00')).toBeOnTheScreen();
});

it('超时后退出确认须重读列表，不承诺保留已可能移除的记录', async () => {
  const { screen, client, press, removeLabel } = await setup('disabled');
  client.post.mockRejectedValueOnce(new ApiError('TIMEOUT', '超时'));
  await press(removeLabel);
  await press('确认移除');
  expect(screen.queryByRole('button', { name: '保留' })).toBeNull();
  await press('返回列表');
  expect(client.post).toHaveBeenCalledTimes(1);
  expect(client.get).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: /^音乐会员，/ })).toBeNull();
  expect(screen.getByRole('alert', { name: /请核对列表/ })).toBeOnTheScreen();
});

it.each(['enabled', 'planned'])('%s 新增时没有移除入口，首次提交也锁定保留和关闭', async status => {
  const { screen, client, press, removeLabel } = await setup(status);
  let finish!: (value: unknown) => void;
  client.post.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await press(removeLabel);
  await press('确认移除');
  for (const name of ['确认移除', '保留', '关闭弹层']) {
    expect(screen.getByRole('button', { name })).toBeDisabled();
  }
  await act(async () => finish({ deleted: true, version: 8 }));
  await press(status === 'enabled' ? '登记订阅' : '新增计划支出');
  expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: removeLabel })).toBeNull();
});

it('无有效回执不报成功，原会话失效后丢弃迟到回执', async () => {
  const { screen, client, current, press, removeLabel } = await setup('enabled');
  client.post.mockResolvedValueOnce({ deleted: false, version: 8 }).mockImplementationOnce(async () => {
    current.mockReturnValue(false);
    return { deleted: true, version: 8 };
  });
  await press(removeLabel);
  await press('确认移除');
  expect(screen.getByRole('alert', { name: /移除结果尚未确认/ })).toBeOnTheScreen();
  await press('确认移除');
  await waitFor(() => expect(client.post).toHaveBeenCalledTimes(2));
  expect(client.get).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/^已移除/)).toBeNull();
});
