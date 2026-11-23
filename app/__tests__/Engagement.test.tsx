import React from 'react';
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
async function setup(loseResponse = false, unavailable = false) {
  let vault: Vault = { active: { token: 'b'.repeat(43), expiresAt: '2099-01-01T00:00:00Z' }, revocations: [], changes: [] };
  let done = false, lost = false;
  const http = jest.fn(async (url: string, _options?: RequestInit) => {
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
  expect(view.getByLabelText('连续记账 0 天')).toBeTruthy();
  expect(vault().checkInReceipts).toEqual([]);
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '积分余额 20' })); });
  await waitFor(() => expect(view.getByText('本次快照余额 20 积分')).toBeTruthy());
  expect(view.getByText('每日签到')).toBeTruthy(); expect(view.getByText('余额 20')).toBeTruthy();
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
  expect(view.getByRole('button', { name: '签到：签到' }).props.accessibilityState.disabled).toBe(true);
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
