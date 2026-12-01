import React from 'react';
import { Pressable, Text } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import * as Keychain from 'react-native-keychain';
import { ApiError } from '../src/api/client';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import {
  buildCreateBody, classifyFailure, pendingAddStore, type AddPayload,
} from '../src/screens/ledger/addEntry';
import type { Category } from '../src/screens/ledger/ledgerApi';
import { AddEntrySheet } from '../src/screens/ledger/LedgerSheets';
import { installmentsEnabled } from '../src/screens/ledger/installment';
import { useAddEntry } from '../src/screens/ledger/useAddEntry';

jest.mock('../src/screens/ledger/installment', () => ({
  ...jest.requireActual('../src/screens/ledger/installment'),
  installmentsEnabled: jest.fn(() => false),
}));

const stamp = '2026-11-01T00:00:00.000Z';
const category = (id: string, name: string, direction: 'expense' | 'income'): Category => ({
  id: id.repeat(32), name, icon: 'other', direction, isPreset: true, createdAt: stamp, updatedAt: stamp,
});
const DINING = category('a', '餐饮', 'expense');
const LIVING = category('b', '生活', 'expense');
const ALLOWANCE = category('c', '生活费', 'income');
const CATEGORIES = [DINING, LIVING, ALLOWANCE];

const base: AddPayload = {
  amount: '12.00', direction: 'expense', categoryId: null, merchant: null, note: null, scene: null,
};

type Post = jest.Mock<Promise<unknown>, [string, unknown, { headers: Record<string, string> }]>;

function fakeSession(categories: () => Promise<Category[]> = async () => CATEGORIES) {
  let snapshot = { status: 'authenticated' as const, userId: 'alice', pending: 0 };
  const listeners = new Set<() => void>();
  const client = {
    get: jest.fn(async (path: string) => {
      if (path.startsWith('/categories')) return categories();
      return {};
    }),
    post: jest.fn() as Post,
  };
  const manager = {
    baseUrl: 'http://10.0.2.2:8080',
    scope: () => ({ client, signal: new AbortController().signal, current: () => true, token: 't' }),
    restore: jest.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => snapshot,
  } as unknown as SessionManager;
  const switchTo = (userId: string) => {
    snapshot = { ...snapshot, userId };
    listeners.forEach(listener => listener());
  };
  return { manager, client, switchTo };
}

function Recorder({ label, onSaved }: { label: string; onSaved: () => void }) {
  const recorder = useAddEntry(onSaved);
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint="打开记一笔" onPress={recorder.show}>
        <Text>{label}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`${label}-关闭`} accessibilityHint="模拟返回键关闭面板" onPress={recorder.close}>
        <Text>关闭</Text>
      </Pressable>
      <AddEntrySheet
        visible={recorder.open}
        categories={recorder.categories}
        categoryStatus={recorder.categoryStatus}
        onRetryCategories={recorder.reloadCategories}
        busy={recorder.busy}
        error={recorder.error}
        pending={recorder.pending}
        onClose={recorder.close}
        onSave={recorder.save}
        onRetry={recorder.retry}
        onAbandon={recorder.abandon}
        onInstallmentSaved={recorder.onInstallmentSaved}
      />
    </>
  );
}

async function setup(session = fakeSession(), screens = ['首页记一笔']) {
  const onSaved = jest.fn();
  const screen = await render(
    <SafeAreaProvider>
      <SessionProvider manager={session.manager}>
        {screens.map(label => <Recorder key={label} label={label} onSaved={onSaved} />)}
      </SessionProvider>
    </SafeAreaProvider>,
  );
  return { screen, onSaved, ...session };
}

type Screen = Awaited<ReturnType<typeof setup>>['screen'];

async function open(screen: Screen, label = '首页记一笔') {
  await fireEvent.press(screen.getByLabelText(label));
  await screen.findByLabelText(/^金额 ¥/);
}

async function type(screen: Screen, keys: string) {
  for (const key of keys) {
    await fireEvent.press(screen.getByLabelText(key));
  }
}

const keyOf = (post: Post, call: number) => post.mock.calls[call][2].headers['Idempotency-Key'];

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true;
});

beforeEach(() => {
  pendingAddStore.reset();
});

describe('分期录入与恢复', () => {
  const batchId = 'a'.repeat(32);
  let persisted: Awaited<ReturnType<typeof Keychain.getGenericPassword>>;

  beforeEach(() => {
    jest.mocked(installmentsEnabled).mockReturnValue(true);
    persisted = false;
    jest.mocked(Keychain.getGenericPassword).mockImplementation(async () => persisted);
    jest.mocked(Keychain.setGenericPassword).mockImplementation(async (username, password, options) => {
      persisted = { username, password, service: options?.service ?? '', storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH };
      return { service: options?.service ?? '', storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH };
    });
    jest.mocked(Keychain.resetGenericPassword).mockImplementation(async () => {
      persisted = false;
      return true;
    });
  });
  afterEach(() => {
    jest.mocked(installmentsEnabled).mockReturnValue(false);
    jest.mocked(Keychain.getGenericPassword).mockReset();
    jest.mocked(Keychain.setGenericPassword).mockReset();
    jest.mocked(Keychain.resetGenericPassword).mockReset();
  });

  it('旧路由 404 后重开面板仍使用原键和载荷，成功展示服务端各期', async () => {
    const { screen, client, onSaved } = await setup();
    client.post.mockImplementationOnce(async () => {
      expect(persisted).toBeTruthy();
      throw new ApiError('NOT_FOUND', 'old version', 404);
    }).mockImplementationOnce(async () => {
      const [, input] = client.post.mock.calls[0];
      const original = input as { firstOccurredOn: string };
      return { batchId, totalAmount: '0.03', periodCount: 2, entries: [
        { id: '1', amount: '0.02', direction: 'expense', occurredOn: original.firstOccurredOn,
          installment: { batchId, periodIndex: 1, periodCount: 2 } },
        { id: '2', amount: '0.01', direction: 'expense', occurredOn: '2099-01-01',
          installment: { batchId, periodIndex: 2, periodCount: 2 } },
      ] };
    });
    await open(screen);
    await fireEvent.press(screen.getByRole('button', { name: '分期记账' }));
    const confirm = await screen.findByRole('button', { name: '确认生成分期' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await fireEvent.changeText(screen.getByLabelText('总金额（元）'), '0.01');
    await fireEvent.press(confirm);
    await screen.findByText('每期金额至少为 0.01 元');
    expect(client.post).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByLabelText('总金额（元）'), '0.03');
    await fireEvent.changeText(screen.getByLabelText('期数'), '2');
    await fireEvent.press(confirm);
    await screen.findByRole('button', { name: '重试原操作' });
    expect(onSaved).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: '关闭弹层' }));
    await fireEvent.press(screen.getByRole('button', { name: '分期记账' }));
    const retry = await screen.findByRole('button', { name: '重试原操作' });
    await fireEvent.press(retry);
    await screen.findByRole('header', { name: '分期已入账' });
    expect(screen.getByText('第 2 期')).toBeOnTheScreen();
    expect(screen.getByText('¥0.02')).toBeOnTheScreen();
    expect(client.post.mock.calls[1][1]).toEqual(client.post.mock.calls[0][1]);
    expect(keyOf(client.post, 1)).toBe(keyOf(client.post, 0));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(persisted).toBe(false);
  });

  it('服务端无法重建原结果时只提供核对入口', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('IDEMPOTENCY_RESULT_UNAVAILABLE', 'unavailable', 409));
    await open(screen);
    await fireEvent.press(screen.getByRole('button', { name: '分期记账' }));
    const confirm = await screen.findByRole('button', { name: '确认生成分期' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await fireEvent.changeText(screen.getByLabelText('总金额（元）'), '10');
    await fireEvent.press(confirm);
    await screen.findByText(/原分期已入账/);
    expect(screen.queryByRole('button', { name: '重试原操作' })).toBeNull();
    expect(screen.getByRole('button', { name: '结束确认，到账单核对' })).toBeOnTheScreen();
  });
});

describe('记一笔请求体', () => {
  it('只填金额与方向时只发送这两个字段，不发送日期与空值', () => {
    expect(buildCreateBody(base)).toEqual({ amount: '12.00', direction: 'expense' });
  });

  it('填写的分类、商户、备注与支出场景照常发送', () => {
    expect(buildCreateBody({
      ...base, categoryId: DINING.id, merchant: '三食堂', note: '午饭', scene: 'takeout',
    })).toEqual({
      amount: '12.00', direction: 'expense', categoryId: DINING.id,
      merchant: '三食堂', note: '午饭', scene: 'takeout',
    });
  });

  it('收入不发送场景', () => {
    expect(buildCreateBody({ ...base, direction: 'income', scene: 'takeout' }))
      .toEqual({ amount: '12.00', direction: 'income' });
  });
});

describe('记账失败分类', () => {
  const cases: [string, string, unknown][] = [
    ['断网', 'pending', new ApiError('NETWORK_ERROR', 'x')],
    ['超时', 'pending', new ApiError('TIMEOUT', 'x')],
    ['取消', 'pending', new ApiError('ABORTED', 'x')],
    ['门禁关闭 503', 'pending', new ApiError('LEDGER_TEMPORARILY_UNAVAILABLE', 'x', 503)],
    ['服务端 500', 'pending', new ApiError('INTERNAL_ERROR', 'x', 500)],
    ['处理中 409', 'pending', new ApiError('REQUEST_IN_PROGRESS', 'x', 409)],
    ['限流 429', 'pending', new ApiError('RATE_LIMITED', 'x', 429)],
    ['非接口异常', 'pending', new Error('boom')],
    ['金额非法', 'fixable', new ApiError('INVALID_AMOUNT', 'x', 400)],
    ['分类不可用', 'fixable', new ApiError('CATEGORY_UNAVAILABLE', 'x', 409)],
    ['其他 4xx', 'fixable', new ApiError('SOMETHING', 'x', 422)],
    ['登录失效', 'session', new ApiError('AUTHENTICATION_FAILED', 'x', 401)],
    ['幂等冲突', 'conflict', new ApiError('IDEMPOTENCY_CONFLICT', 'x', 409)],
    ['回执不可用', 'conflict', new ApiError('IDEMPOTENCY_RESULT_UNAVAILABLE', 'x', 409)],
  ];
  it.each(cases)('%s → %s', (_name, kind, error) => {
    expect(classifyFailure(error).kind).toBe(kind);
  });

  it('重试原操作时收到明确拒绝或登录失效仍按未确认处理', () => {
    expect(classifyFailure(new ApiError('INVALID_AMOUNT', 'x', 400), true).kind).toBe('pending');
    expect(classifyFailure(new ApiError('AUTHENTICATION_FAILED', 'x', 401), true).kind).toBe('pending');
    expect(classifyFailure(new ApiError('IDEMPOTENCY_CONFLICT', 'x', 409), true).kind).toBe('conflict');
  });
});

describe('记一笔提交', () => {
  it('只输入金额即可保存：带幂等键提交、成功后关闭面板并回调', async () => {
    const { screen, client, onSaved } = await setup();
    client.post.mockResolvedValueOnce({ id: 'x' });
    await open(screen);
    await type(screen, '12');
    await fireEvent.press(screen.getByLabelText('保存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(client.post).toHaveBeenCalledWith(
      '/ledger/entries',
      { amount: '12.00', direction: 'expense' },
      expect.objectContaining({ headers: { 'Idempotency-Key': expect.stringMatching(/^[0-9a-f]{48}$/) } }),
    );
    await waitFor(() => expect(screen.queryByLabelText(/^金额 ¥/)).toBeNull());
  });

  it('提交中连点只发一次请求', async () => {
    const { screen, client } = await setup();
    client.post.mockReturnValue(new Promise(() => undefined));
    await open(screen);
    await type(screen, '5');
    await fireEvent.press(screen.getByLabelText('保存'));
    await fireEvent.press(screen.getByLabelText('保存'));
    await fireEvent.press(screen.getByLabelText('保存'));
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it('断网后进入未同步并锁定原内容，重试原操作复用同一键和载荷', async () => {
    const { screen, client, onSaved } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', '网络请求失败'));
    await open(screen);
    await type(screen, '12');
    await fireEvent.press(screen.getByLabelText('餐饮'));
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByText(/未同步/);
    expect(screen.queryByLabelText('保存')).toBeNull();
    // 锁定：键盘、方向、分类都不能改。
    await fireEvent.press(screen.getByLabelText('9'));
    await fireEvent.press(screen.getByLabelText('收入'));
    await fireEvent.press(screen.getByLabelText('生活'));
    expect(screen.getByText('¥12.00')).toBeTruthy();
    expect(screen.getByLabelText('支出').props.accessibilityState.selected).toBe(true);
    expect(screen.getByLabelText('餐饮').props.accessibilityState.selected).toBe(true);

    client.post.mockResolvedValueOnce({ id: 'x' });
    await fireEvent.press(screen.getByLabelText('重试原操作'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(client.post).toHaveBeenCalledTimes(2);
    expect(client.post.mock.calls[1][1]).toEqual(client.post.mock.calls[0][1]);
    expect(keyOf(client.post, 1)).toBe(keyOf(client.post, 0));
    expect(pendingAddStore.get('alice')).toBeUndefined();
  });

  it('重试仍未确认时继续锁定并提示稍后再试', async () => {
    const { screen, client } = await setup();
    client.post
      .mockRejectedValueOnce(new ApiError('TIMEOUT', '请求超时'))
      .mockRejectedValueOnce(new ApiError('INVALID_AMOUNT', 'x', 400));
    await open(screen);
    await type(screen, '3');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByLabelText('重试原操作');
    await fireEvent.press(screen.getByLabelText('重试原操作'));
    await screen.findByText(/重试没有得到确认结果/);
    expect(screen.getByLabelText('重试原操作')).toBeTruthy();
    expect(keyOf(client.post, 1)).toBe(keyOf(client.post, 0));
  });

  it('未同步的原操作在另一页面打开记一笔时仍需确认，不能另起新键', async () => {
    const { screen, client } = await setup(fakeSession(), ['首页记一笔', '账单记一笔']);
    client.post.mockRejectedValueOnce(new ApiError('LEDGER_TEMPORARILY_UNAVAILABLE', 'x', 503));
    await open(screen, '首页记一笔');
    await type(screen, '7');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByText(/记账暂时不可用/);
    await fireEvent.press(screen.getByLabelText('首页记一笔-关闭'));
    await waitFor(() => expect(screen.queryByLabelText(/^金额 ¥/)).toBeNull());
    await open(screen, '账单记一笔');
    expect(screen.getByText('¥7.00')).toBeTruthy();
    expect(screen.getByLabelText('重试原操作')).toBeTruthy();
    expect(screen.queryByLabelText('保存')).toBeNull();
  });

  it('放弃原操作后解锁，下一次保存使用新键', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    await open(screen);
    await type(screen, '4');
    await fireEvent.press(screen.getByLabelText('保存'));
    await fireEvent.press(await screen.findByLabelText('放弃，到账单核对'));
    await waitFor(() => expect(screen.queryByLabelText(/^金额 ¥/)).toBeNull());
    expect(pendingAddStore.get('alice')).toBeUndefined();
    client.post.mockResolvedValueOnce({ id: 'x' });
    await open(screen);
    await type(screen, '4');
    await fireEvent.press(screen.getByLabelText('保存'));
    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(2));
    expect(keyOf(client.post, 1)).not.toBe(keyOf(client.post, 0));
  });

  it('幂等冲突不自动重试，只提示到账单核对', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('IDEMPOTENCY_RESULT_UNAVAILABLE', 'x', 409));
    await open(screen);
    await type(screen, '6');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByText(/不要重复记账/);
    expect(screen.queryByLabelText('重试原操作')).toBeNull();
    expect(screen.queryByLabelText('保存')).toBeNull();
    await fireEvent.press(screen.getByLabelText('知道了，到账单核对'));
    await waitFor(() => expect(screen.queryByLabelText(/^金额 ¥/)).toBeNull());
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it('可修正的错误解锁表单，修改后作为新操作提交', async () => {
    const { screen, client, onSaved } = await setup();
    client.post
      .mockRejectedValueOnce(new ApiError('CATEGORY_UNAVAILABLE', 'x', 409))
      .mockResolvedValueOnce({ id: 'x' });
    await open(screen);
    await type(screen, '8');
    await fireEvent.press(screen.getByLabelText('餐饮'));
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByText(/该分类已不可用/);
    await fireEvent.press(screen.getByLabelText('生活'));
    await fireEvent.press(screen.getByLabelText('保存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(client.post.mock.calls[1][1]).toEqual({ amount: '8.00', direction: 'expense', categoryId: LIVING.id });
    expect(keyOf(client.post, 1)).not.toBe(keyOf(client.post, 0));
  });

  it('首次提交登录失效时提示重新登录，不保留待确认操作', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('AUTHENTICATION_FAILED', 'x', 401));
    await open(screen);
    await type(screen, '2');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByText('登录状态已失效，请重新登录后再记账');
    expect(pendingAddStore.get('alice')).toBeUndefined();
    expect(screen.getByLabelText('保存')).toBeTruthy();
  });

  it('换号后看不到上一个用户的待确认操作，换回来仍可继续确认', async () => {
    const session = fakeSession();
    const { screen, client, switchTo } = await setup(session);
    client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    await open(screen);
    await type(screen, '9');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByLabelText('重试原操作');
    await fireEvent.press(screen.getByLabelText('首页记一笔-关闭'));
    await waitFor(() => expect(screen.queryByLabelText(/^金额 ¥/)).toBeNull());

    await act(async () => { switchTo('bob'); });
    await open(screen);
    expect(screen.getByText('¥0.00')).toBeTruthy();
    expect(screen.getByLabelText('保存')).toBeTruthy();
    expect(screen.queryByLabelText('重试原操作')).toBeNull();
    await fireEvent.press(screen.getByLabelText('首页记一笔-关闭'));

    await act(async () => { switchTo('alice'); });
    await open(screen);
    expect(screen.getByText('¥9.00')).toBeTruthy();
    expect(screen.getByLabelText('重试原操作')).toBeTruthy();
  });

  it('切换分类后不残留餐饮场景；再点已选分类取消选择', async () => {
    const { screen, client } = await setup();
    client.post.mockResolvedValue({ id: 'x' });
    await open(screen);
    await type(screen, '15');
    await fireEvent.press(screen.getByLabelText('餐饮'));
    await fireEvent.press(screen.getByLabelText('外卖'));
    await fireEvent.press(screen.getByLabelText('生活'));
    await fireEvent.press(screen.getByLabelText('生活'));
    await fireEvent.press(screen.getByLabelText('保存'));
    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(1));
    expect(client.post.mock.calls[0][1]).toEqual({ amount: '15.00', direction: 'expense' });
  });
});

describe('记一笔分类状态', () => {
  it('分类读取失败可重试，失败期间仍可不选分类保存', async () => {
    let fail = true;
    const { screen } = await setup(fakeSession(async () => {
      if (fail) throw new ApiError('NETWORK_ERROR', 'x');
      return CATEGORIES;
    }));
    await open(screen);
    await screen.findByText('分类读取失败，可以先不选分类直接保存');
    expect(screen.getByLabelText('保存')).toBeTruthy();
    fail = false;
    await fireEvent.press(screen.getByLabelText('重新读取分类'));
    await screen.findByLabelText('餐饮');
    expect(screen.queryByText('分类读取失败，可以先不选分类直接保存')).toBeNull();
  });

  it('再次打开时刷新失败仍保留上次分类，并提示可能不是最新', async () => {
    let calls = 0;
    const { screen } = await setup(fakeSession(async () => {
      calls += 1;
      if (calls > 1) throw new ApiError('NETWORK_ERROR', 'x');
      return CATEGORIES;
    }));
    await open(screen);
    await screen.findByLabelText('餐饮');
    await fireEvent.press(screen.getByLabelText('首页记一笔-关闭'));
    await open(screen);
    await screen.findByText('分类刷新失败，显示的可能不是最新分类');
    expect(screen.getByLabelText('餐饮')).toBeTruthy();
  });

  it('待确认原操作锁定时不显示分类状态提示', async () => {
    const { screen, client } = await setup(fakeSession(async () => {
      throw new ApiError('NETWORK_ERROR', 'x');
    }));
    client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    await open(screen);
    await screen.findByText('分类读取失败，可以先不选分类直接保存');
    await type(screen, '1');
    await fireEvent.press(screen.getByLabelText('保存'));
    await screen.findByLabelText('重试原操作');
    expect(screen.queryByText('分类读取失败，可以先不选分类直接保存')).toBeNull();
    expect(screen.queryByLabelText('重新读取分类')).toBeNull();
  });

  it('读取中显示提示', async () => {
    const { screen } = await setup(fakeSession(() => new Promise(() => undefined)));
    await open(screen);
    expect(screen.getByText('分类加载中…')).toBeTruthy();
  });

  it('没有分类时提示可直接保存为未分类', async () => {
    const { screen, client, onSaved } = await setup(fakeSession(async () => []));
    client.post.mockResolvedValueOnce({ id: 'x' });
    await open(screen);
    await screen.findByText('暂无支出分类，可以不选分类直接保存');
    await type(screen, '1');
    await fireEvent.press(screen.getByLabelText('保存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });
});
