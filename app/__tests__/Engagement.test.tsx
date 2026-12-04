import React from 'react';
import { StyleSheet } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { Vault, parseVault } from '../src/auth/vault';
import { RootNavigator } from '../src/navigation/RootNavigator';
import { parsePointPage, parseSummary } from '../src/engagement/engagement';

const userId = 'a'.repeat(32), day = '2026-11-23';
function summary(done = false) {
  return { businessDay: day, serverNow: `${day}T04:00:00Z`, nextResetAt: `${day}T16:00:00Z`, rulesVersion: 'points-v1', trackingStartedOn: day,
    account: { balance: done ? '20' : '0', reserved: '0', available: done ? '20' : '0', version: done ? 1 : 0 },
    tasks: ['import', 'ai', 'checkin'].map(kind => ({ kind, reward: '20', state: kind === 'checkin' && done ? 'completed' : 'incomplete' })),
    streak: { currentDays: 0, lastActivityDay: null } };
}
function reply(data: unknown) { return { status: 200, ok: true, json: async () => ({ data }) }; }
async function setup(loseResponse = false, unavailable = false, initial: Partial<Vault> = {},
  intercept?: (url: string, options?: RequestInit) => ReturnType<typeof reply> | Promise<ReturnType<typeof reply>> | undefined) {
  let vault: Vault = { active: { token: 'b'.repeat(43), expiresAt: '2099-01-01T00:00:00Z' }, revocations: [], changes: [], ...initial };
  let done = false, lost = false;
  const http = jest.fn(async (url: string, _options?: RequestInit) => {
    const intercepted = intercept?.(url, _options);
    if (intercepted !== undefined) return intercepted;
    if (url.endsWith('/auth/me')) return reply({ userId });
    if (url.endsWith('/users/me')) return reply({ userId, account: 'student', nickname: null, school: null, grade: null, version: 1, avatarUrl: null });
    if (url.endsWith('/engagement/summary')) {
      if (unavailable) throw new Error('network');
      return reply(summary(done));
    }
    if (url.endsWith('/engagement/check-ins')) {
      done = true;
      if (loseResponse && !lost) { lost = true; throw new Error('response lost after commit'); }
      return reply({ granted: true, reward: '20', businessDay: day, rulesVersion: 'points-v1', checkInId: 'c'.repeat(32), rewardEntryId: 'c'.repeat(32) });
    }
    if (url.includes('/engagement/points/entries')) return reply({
      items: done ? [{ id: 'c'.repeat(32), sequence: '1', businessDay: day, createdAt: `${day}T04:00:00Z`, reason: 'checkin', delta: '20', balanceAfter: '20' }] : [],
      nextCursor: null, snapshot: { accountVersion: done ? 1 : 0, balance: done ? '20' : '0', lastSequence: done ? '1' : '0' },
    });
    return reply({});
  });
  const store = { read: async () => vault, write: async (value: Vault) => { vault = value; } };
  const manager = new SessionManager('https://api.example.com', store, http as unknown as typeof fetch);
  const view = await render(<SafeAreaProvider><SessionProvider manager={manager}><NavigationContainer><RootNavigator /></NavigationContainer></SessionProvider></SafeAreaProvider>);
  await waitFor(() => expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy());
  return { view, manager, store, vault: () => vault, http };
}
beforeAll(() => { (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true; });

test('零余额签到显示真实 20 分、任务完成；签到不增加记账天数，流水可核对', async () => {
  const { view, vault } = await setup();
  await waitFor(() => expect(view.getByRole('button', { name: '积分余额 0' })).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '签到：签到' })); });
  await waitFor(() => expect(view.getByRole('button', { name: '积分余额 20' })).toBeTruthy());
  expect(view.getByRole('button', { name: '签到：已完成' }).props.accessibilityState.disabled).toBe(true);
  expect(view.getByRole('text', { name: '连续记账 0 天，火焰已熄灭' })).toBeTruthy();
  expect(vault().checkInReceipts).toEqual([]);
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '积分余额 20' })); });
  await waitFor(() => expect(view.getByText('本次快照余额 20 积分')).toBeTruthy());
  expect(view.getByText('每日签到')).toBeTruthy(); expect(view.getByText('余额 20')).toBeTruthy();
});

test('今日任务完成后统一签到的外观，仍能打开记账', async () => {
  const completed = { ...summary(true), recordTask: { kind: 'record', state: 'completed', reward: '20' } };
  completed.tasks.forEach(task => { task.state = 'completed'; });
  const { view } = await setup(false, false, {}, url =>
    url.endsWith('/engagement/summary') ? reply(completed) : undefined);

  const checkIn = await view.findByRole('button', { name: '签到：已完成' });
  const ask = view.getByRole('button', { name: '问问 AI：已完成' });
  const record = view.getByRole('button', { name: '记一笔账' });
  expect(StyleSheet.flatten(ask.props.style)).toEqual(StyleSheet.flatten(checkIn.props.style));
  expect(StyleSheet.flatten(record.props.style)).toEqual(StyleSheet.flatten(checkIn.props.style));
  expect(record).toHaveAccessibilityValue({ text: '已完成' });
  expect(record).toBeEnabled();
});

test('从账单返回首页且刷新仍在等待时，已完成的任务不会短暂变回前往', async () => {
  const completed = { ...summary(true), recordTask: { kind: 'record', state: 'completed', reward: '20' } };
  completed.tasks.forEach(task => { task.state = 'completed'; });
  let refreshPending = false;
  let finish: (value: ReturnType<typeof reply>) => void = () => {};
  const refresh = jest.fn(() => new Promise<ReturnType<typeof reply>>(resolve => { finish = resolve; }));
  const { view, http } = await setup(false, false, {}, url => {
    if (url.endsWith('/engagement/summary')) return refreshPending ? refresh() : reply(completed);
    if (url.includes('/ledger/entries?')) {
      return reply({ items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } });
    }
    if (url.endsWith('/categories')) return reply([]);
  });

  await view.findByRole('button', { name: '签到：已完成' });
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await view.findByLabelText('向小禾提问', { includeHiddenElements: true });
  expect(http.mock.calls.filter(([url]) => url.endsWith('/engagement/summary'))).toHaveLength(1);
  refreshPending = true;
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(view.queryByRole('button', { name: '签到：签到' })).toBeNull();
  expect(await view.findByRole('button', { name: '签到：已完成' })).toBeDisabled();
  expect(view.getByRole('button', { name: '问问 AI：已完成' })).toBeDisabled();
  expect(view.getByRole('button', { name: '记一笔账' })).toHaveAccessibilityValue({ text: '已完成' });
  await act(() => { finish(reply(completed)); });
});

test('提交成功后断网保留原键，用户重试恢复结果，不能因首页已完成丢失确认入口', async () => {
  const { view, vault, http } = await setup(true);
  await waitFor(() => expect(view.getByRole('button', { name: '签到：签到' }).props.accessibilityState.disabled).toBe(false));
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '签到：签到' })); });
  await waitFor(() => expect(view.getByRole('button', { name: '签到：重试签到' }).props.accessibilityState.disabled).toBe(false));
  expect(vault().checkInReceipts).toHaveLength(1);
  expect(parseVault(JSON.stringify(vault())).checkInReceipts).toHaveLength(1);
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '签到：重试签到' })); });
  await waitFor(() => expect(view.getByRole('button', { name: '签到：已完成' })).toBeTruthy());
  const calls = http.mock.calls.filter(([url]) => url.endsWith('/engagement/check-ins'));
  expect(calls).toHaveLength(2);
  expect(new Headers(calls[0][1]?.headers).get('Idempotency-Key')).toBe(new Headers(calls[1][1]?.headers).get('Idempotency-Key'));
  expect(calls[0][1]?.body).toBe(calls[1][1]?.body); expect(vault().checkInReceipts).toEqual([]);
});

test('读取失败显示不可用并提供重试，不伪报零余额或签到成功', async () => {
  const { view } = await setup(false, true);
  await waitFor(() => expect(view.getByRole('button', { name: '重试积分和任务' })).toBeTruthy());
  expect(view.queryByRole('button', { name: '积分余额 0' })).toBeNull();
  expect(view.getByRole('text', { name: '连续记账天数暂时不可用' })).toBeTruthy();
  expect(view.getByRole('button', { name: '签到：签到' }).props.accessibilityState.disabled).toBe(true);
  expect(view.getAllByText('奖励待确认')).toHaveLength(3);
});

test('跨日旧回执不可恢复：核对完整流水后归档证据，另一次明确点击才创建今天新键', async () => {
  const old = { userId, key: 'o'.repeat(48), rulesVersion: 'points-v1', businessDay: '2026-11-22' };
  const { view, http, vault } = await setup(false, false, { checkInReceipts: [old] }, (url, options) => {
    if (url.endsWith('/engagement/check-ins') && new Headers(options?.headers).get('Idempotency-Key') === old.key) {
      return { status: 409, ok: false, json: async () => ({ data: undefined }), headers: new Headers(),
        text: async () => JSON.stringify({ error: { code: 'IDEMPOTENCY_RESULT_UNAVAILABLE', message: '核对流水' } }) };
    }
    return undefined;
  });
  await waitFor(() => expect(view.getByRole('button', { name: '签到：重试签到' }).props.accessibilityState.disabled).toBe(false));
  await act(async () => fireEvent.press(view.getByRole('button', { name: '签到：重试签到' })));
  expect(vault().checkInReceipts).toEqual([old]);
  await act(async () => fireEvent.press(view.getByRole('button', { name: '积分余额 0' })));
  const end = await view.findByRole('button', { name: '已核对流水，保留旧签到记录并结束重试' });
  await act(async () => fireEvent.press(end));
  expect(vault().archivedCheckInReceipts).toEqual([old]);
  expect(parseVault(JSON.stringify(vault())).archivedCheckInReceipts).toEqual([old]);
  expect(http.mock.calls.filter(([url]) => url.endsWith('/engagement/check-ins'))).toHaveLength(1);
  await act(async () => fireEvent.press(view.getByRole('button', { name: '签到：签到' })));
  const posts = http.mock.calls.filter(([url]) => url.endsWith('/engagement/check-ins'));
  expect(posts).toHaveLength(2);
  expect(JSON.parse(posts[0][1]?.body as string).businessDay).toBe(old.businessDay);
  expect(JSON.parse(posts[1][1]?.body as string).businessDay).toBe(day);
  expect(new Headers(posts[1][1]?.headers).get('Idempotency-Key')).not.toBe(old.key);
  expect(vault().archivedCheckInReceipts).toEqual([old]);
});

test('安全凭据拒绝跨用户重复的待确认签到与非法键', () => {
  const receipt = { userId, businessDay: day, rulesVersion: 'points-v1', key: 'a'.repeat(48) };
  expect(() => parseVault(JSON.stringify({ revocations: [], changes: [], checkInReceipts: [receipt, receipt] }))).toThrow();
  expect(() => parseVault(JSON.stringify({ revocations: [], changes: [], checkInReceipts: [{ ...receipt, key: '' }] }))).toThrow();
});

test('接口校验保持 64 位整数精度，拒绝不一致余额、重复任务及倒序分页错误', () => {
  const value = summary();
  value.account.balance = '9223372036854775807'; value.account.available = value.account.balance;
  expect(parseSummary(value).account.balance).toBe('9223372036854775807');
  expect(() => parseSummary({ ...value, account: { ...value.account, balance: '9223372036854775808' } })).toThrow();
  expect(() => parseSummary({ ...value, account: { ...value.account, available: '0' } })).toThrow();
  expect(() => parseSummary({ ...value, tasks: [value.tasks[0], value.tasks[0], value.tasks[2]] })).toThrow();
  expect(() => parsePointPage({ items: [{ sequence: '2', delta: '1.5' }], nextCursor: null, snapshot: { balance: '0', lastSequence: '2', accountVersion: 0 } })).toThrow();
});

test('积分流水同页兼容每日记账、校园赛季、兑换与签到', () => {
  const point = { businessDay: day, createdAt: `${day}T08:00:00.000Z` };
  const page = {
    items: [
      { ...point, id: 'd'.repeat(32), reason: 'import', taskPurpose: 'record', sequence: '4', delta: '20', balanceAfter: '71' },
      { ...point, id: 'c'.repeat(32), reason: 'campus_season', sequence: '3', delta: '30', balanceAfter: '51' },
      { ...point, id: 'b'.repeat(32), reason: 'campus_exchange', sequence: '2', delta: '1', balanceAfter: '21' },
      { ...point, id: 'a'.repeat(32), reason: 'checkin', sequence: '1', delta: '20', balanceAfter: '20' },
    ],
    nextCursor: null,
    snapshot: { accountVersion: 4, balance: '71', lastSequence: '4' },
  };
  expect(parsePointPage(page)).toEqual(page);
});
