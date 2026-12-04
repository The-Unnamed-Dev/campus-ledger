import { MotionProvider } from '../src/motion/MotionProvider';
import React from 'react';
import { AccessibilityInfo, Pressable, ScrollView, Text } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ApiError } from '../src/api/client';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { pendingAddStore } from '../src/screens/ledger/addEntry';
import {
  categoryEvents, categoryNameError, classifyCategoryFailure,
} from '../src/screens/ledger/customCategory';
import type { Category } from '../src/screens/ledger/ledgerApi';
import { LedgerScreen } from '../src/screens/ledger/LedgerScreen';
import { AddEntrySheet, categoryColor } from '../src/screens/ledger/LedgerSheets';
import { useAddEntry } from '../src/screens/ledger/useAddEntry';

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => true,
  useFocusEffect: (effect: () => void) => {
    const runtime = jest.requireActual('react') as typeof import('react');
    runtime.useEffect(effect, [effect]);
  },
}));

const stamp = '2026-11-01T00:00:00.000Z';
const preset = (id: string, name: string, direction: 'expense' | 'income', icon = 'other'): Category => ({
  id: id.repeat(32), name, icon, direction, isPreset: true, createdAt: stamp, updatedAt: stamp,
});
const custom = (id: string, name: string, direction: 'expense' | 'income', icon = 'health'): Category => ({
  ...preset(id, name, direction, icon), isPreset: false,
});
const DINING = preset('a', '餐饮', 'expense', 'food');
const LIVING = preset('b', '生活', 'expense', 'shopping');
const ALLOWANCE = preset('c', '生活费', 'income', 'salary');
const GYM = custom('d', '健身', 'expense');
const TEA = custom('e', '奶茶', 'expense', 'food');

type Call = [string, unknown?, { headers: Record<string, string> }?];

function fakeSession(initial: Category[] = [DINING, LIVING, ALLOWANCE, GYM], counts: Record<string, number> = {}) {
  let categories = initial;
  const snapshot = { status: 'authenticated' as const, userId: 'alice', pending: 0 };
  const client = {
    get: jest.fn(async (path: string) => {
      if (path.startsWith('/categories')) return categories;
      if (path.startsWith('/ledger/entries')) {
        const id = /categoryId=([a-f0-9]+)/.exec(path)?.[1] ?? '';
        return { items: [], nextCursor: null, totalCount: counts[id] ?? 0,
          totals: { income: '0.00', expense: '0.00', balance: '0.00' } };
      }
      if (path.startsWith('/budgets')) {
        return { period: 'month', start: '2026-11-01', end: '2026-11-30', budget: null,
          progress: { spent: '0.00', remaining: null, ratioBps: null, overBudget: false } };
      }
      return {};
    }),
    post: jest.fn<Promise<unknown>, Call>(),
    delete: jest.fn<Promise<unknown>, [string, { headers: Record<string, string> }]>(),
  };
  const { signal } = new AbortController();
  const manager = {
    scope: () => ({ client, signal, current: () => true, token: 't' }),
    restore: jest.fn(async () => undefined),
    subscribe: () => () => undefined,
    snapshot: () => snapshot,
  } as unknown as SessionManager;
  return { manager, client, setCategories: (list: Category[]) => { categories = list; } };
}

function Recorder() {
  const recorder = useAddEntry(() => undefined);
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel="打开记一笔" accessibilityHint="打开记一笔" onPress={recorder.show}>
        <Text>打开</Text>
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
        categoryActions={recorder.categoryActions}
      />
    </>
  );
}

async function setup(session = fakeSession()) {
  const screen = await render(
    <SafeAreaProvider>
      <MotionProvider>
        <SessionProvider manager={session.manager}>
          <Recorder />
        </SessionProvider>
      </MotionProvider>
    </SafeAreaProvider>,
  );
  await fireEvent.press(screen.getByLabelText('打开记一笔'));
  await screen.findByLabelText(/^金额 ¥/);
  await screen.findByLabelText('生活');
  return { screen, ...session };
}

type Screen = Awaited<ReturnType<typeof setup>>['screen'];

async function openCreate(screen: Screen, name: string) {
  await fireEvent.press(screen.getByLabelText('自定义分类'));
  await fireEvent.changeText(await screen.findByLabelText('名称'), name);
}

const selected = (screen: Screen, label: string) =>
  screen.getByLabelText(label).props.accessibilityState?.selected;

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true;
});

let preference: jest.SpyInstance;
beforeEach(() => {
  // Business regression uses the system's static mode; the scroll test below
  // explicitly covers both settings without changing the business assertions.
  preference = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  pendingAddStore.reset();
});
afterEach(() => preference.mockRestore());

describe('自定义分类名称校验（PRD §10）', () => {
  const existing = [DINING, ALLOWANCE, custom('f', 'Gym', 'expense')];
  it.each([
    ['', '请输入分类名称'],
    ['   ', '请输入分类名称'],
    ['五个字名称', '分类名称最多 4 个字'],
    ['全部', '该名称不可用，请换一个'],
    ['全部分类', '该名称不可用，请换一个'],
    ['餐饮', '已有同名分类'],
    ['gym', '已有同名分类'],
    [' 奶茶 ', null],
    ['🍵🍵🍵🍵', null],
  ])('“%s” → %s', (name, expected) => {
    expect(categoryNameError(name, 'expense', existing)).toBe(expected);
  });

  it('收入与支出可以使用同一名称', () => {
    expect(categoryNameError('餐饮', 'income', existing)).toBeNull();
    expect(categoryNameError('生活费', 'expense', existing)).toBeNull();
  });
});

describe('分类写操作失败分类', () => {
  it.each([
    ['同名 409', new ApiError('CATEGORY_NAME_CONFLICT', 'x', 409), 'rejected'],
    ['有账目 409', new ApiError('CATEGORY_IN_USE', 'x', 409), 'rejected'],
    ['预置 409', new ApiError('CATEGORY_PRESET', 'x', 409), 'rejected'],
    ['不存在 404', new ApiError('NOT_FOUND', 'x', 404), 'rejected'],
    ['校验 400', new ApiError('VALIDATION_ERROR', 'x', 400), 'rejected'],
    ['登录失效', new ApiError('AUTHENTICATION_FAILED', 'x', 401), 'session'],
    ['断网', new ApiError('NETWORK_ERROR', 'x'), 'unknown'],
    ['服务端 503', new ApiError('SERVICE_UNAVAILABLE', 'x', 503), 'unknown'],
    ['限流 429', new ApiError('RATE_LIMITED', 'x', 429), 'unknown'],
    ['非接口异常', new Error('boom'), 'unknown'],
  ])('%s → %s', (_name, error, kind) => {
    expect(classifyCategoryFailure(error).kind).toBe(kind);
  });
});

describe('分类图标与顺序', () => {
  it('自定义分类按所选图标着色，预置分类按名称', () => {
    expect(categoryColor({ name: '奶茶', icon: 'health', isPreset: false })).toBe('#45b36b');
    expect(categoryColor({ name: '餐饮', icon: 'food', isPreset: true })).toBe('#e8804a');
    expect(categoryColor({ name: '餐饮', icon: 'food', isPreset: false })).toBe('#c9773f');
  });

  it('自定义分类排在预置之后、“自定义”之前，保持创建顺序', async () => {
    const outing = custom('g', '出行', 'expense');
    const { screen } = await setup(fakeSession([TEA, DINING, outing, LIVING]));
    const labels = screen.getAllByRole('button')
      .map(node => node.props.accessibilityLabel as string)
      .filter(label => ['餐饮', '生活', '奶茶（自定义）', '出行（自定义）', '自定义分类'].includes(label));
    expect(labels).toEqual(['餐饮', '生活', '奶茶（自定义）', '出行（自定义）', '自定义分类']);
  });
});

describe('新建自定义分类', () => {
  it('填写名称并选图标后添加：带幂等键提交，新分类出现在“自定义”之前并自动选中', async () => {
    const { screen, client } = await setup();
    client.post.mockResolvedValueOnce(TEA);
    await openCreate(screen, ' 奶茶 ');
    expect(screen.getByText('新建支出分类')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('图标：餐饮'));
    await fireEvent.press(screen.getByText('添加'));

    await screen.findByText('已添加分类“奶茶”。');
    const [path, body, options] = client.post.mock.calls[0];
    expect(path).toBe('/categories');
    expect(body).toEqual({ name: '奶茶', icon: 'food', direction: 'expense' });
    expect(options?.headers['Idempotency-Key']).toMatch(/^[a-f0-9]{48}$/);
    expect(screen.queryByText('新建支出分类')).toBeNull();
    expect(selected(screen, '奶茶（自定义）')).toBe(true);

    // 新分类直接用于本次记账。
    client.post.mockResolvedValueOnce({ id: 'x' });
    await fireEvent.press(screen.getByLabelText('5'));
    await fireEvent.press(screen.getByText('保存'));
    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(2));
    expect(client.post.mock.calls[1][1]).toEqual({ amount: '5.00', direction: 'expense', categoryId: TEA.id });
  });

  it.each([false, true])('新分类排在末尾时自动滚到可见位置且不重复滚动（减少动态效果=%s）', async reduced => {
    preference.mockResolvedValue(reduced);
    const scrollToEnd = (ScrollView.prototype as unknown as { scrollToEnd: jest.Mock }).scrollToEnd;
    scrollToEnd.mockClear();
    const { screen, client } = await setup();
    const grid = () => screen.getByLabelText('分类（可选）');
    await fireEvent(grid(), 'contentSizeChange', 360, 200);
    expect(scrollToEnd).not.toHaveBeenCalled();

    client.post.mockResolvedValueOnce(TEA);
    await openCreate(screen, '奶茶');
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText('已添加分类“奶茶”。');
    // 列表已先渲染时，由 onCreated 之后的定时滚动兜底。
    await waitFor(() => expect(scrollToEnd).toHaveBeenCalledTimes(1));
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: !reduced });
    await fireEvent(grid(), 'contentSizeChange', 360, 300);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
  });

  it('新分类在 onCreated 之后才渲染时，由内容高度变化触发滚动且只滚一次', async () => {
    const scrollToEnd = (ScrollView.prototype as unknown as { scrollToEnd: jest.Mock }).scrollToEnd;
    jest.useFakeTimers();
    try {
      const { screen, client } = await setup();
      scrollToEnd.mockClear();
      client.post.mockResolvedValueOnce(TEA);
      await openCreate(screen, '奶茶');
      await fireEvent.press(screen.getByText('添加'));
      await screen.findByText('已添加分类“奶茶”。');
      await fireEvent(screen.getByLabelText('分类（可选）'), 'contentSizeChange', 360, 260);
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(200); });
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('收入方向打开时新建收入分类', async () => {
    const { screen, client } = await setup();
    await fireEvent.press(screen.getByLabelText('收入'));
    client.post.mockResolvedValueOnce(custom('h', '奖金', 'income', 'gift'));
    await openCreate(screen, '奖金');
    expect(screen.getByText('新建收入分类')).toBeTruthy();
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText('已添加分类“奖金”。');
    expect(client.post.mock.calls[0][1]).toEqual({ name: '奖金', icon: 'other', direction: 'income' });
  });

  it('与同方向分类（含预置）重名时本地提示，不发请求', async () => {
    const { screen, client } = await setup();
    await openCreate(screen, '餐饮');
    await fireEvent.press(screen.getByText('添加'));
    expect(screen.getByText('已有同名分类')).toBeTruthy();
    await openCreate(screen, '');
    await fireEvent.press(screen.getByText('添加'));
    expect(screen.getByText('请输入分类名称')).toBeTruthy();
    expect(client.post).not.toHaveBeenCalled();
  });

  it('服务端判定重名时提示并保留弹层', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('CATEGORY_NAME_CONFLICT', 'x', 409));
    await openCreate(screen, 'Cafe');
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText('已有同名分类');
    expect(screen.getByText('新建支出分类')).toBeTruthy();
  });

  it('结果未确认时再点“添加”复用同一请求标识，不会重复新建', async () => {
    const { screen, client } = await setup();
    client.post
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'))
      .mockResolvedValueOnce(TEA);
    await openCreate(screen, '奶茶');
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText(/分类可能已经添加/);
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText('已添加分类“奶茶”。');
    const key = (call: number) => client.post.mock.calls[call][2]?.headers['Idempotency-Key'];
    expect(key(1)).toBe(key(0));
  });

  it('结果未确认后关闭弹层会重新读取分类', async () => {
    const { screen, client } = await setup();
    client.post.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    await openCreate(screen, '奶茶');
    await fireEvent.press(screen.getByText('添加'));
    await screen.findByText(/分类可能已经添加/);
    const before = client.get.mock.calls.filter(([path]) => path.startsWith('/categories')).length;
    // 面板与弹层各有一个“取消”，弹层渲染在后。
    await fireEvent.press(screen.getAllByText('取消').at(-1)!);
    await waitFor(() => {
      expect(client.get.mock.calls.filter(([path]) => path.startsWith('/categories')).length).toBe(before + 1);
    });
  });
});

describe('长按删除自定义分类', () => {
  it('长按预置分类只提示不能删除', async () => {
    const { screen, client } = await setup();
    await fireEvent(screen.getByLabelText('餐饮'), 'longPress');
    expect(screen.getByText('预置分类不能删除，长按自定义分类可删除。')).toBeTruthy();
    expect(client.get.mock.calls.some(([path]) => path.startsWith('/ledger/entries'))).toBe(false);
    expect(selected(screen, '餐饮')).toBe(false);
  });

  it('没有账目：确认后删除，已选中的分类随之取消选择', async () => {
    const { screen, client } = await setup();
    client.delete.mockResolvedValueOnce({ id: GYM.id, deleted: true });
    await fireEvent.press(screen.getByLabelText('健身（自定义）'));
    expect(selected(screen, '健身（自定义）')).toBe(true);
    await fireEvent(screen.getByLabelText('健身（自定义）'), 'longPress');
    await screen.findByText('删除后，记一笔、账目详情和账单筛选中不再显示该分类。');
    expect(client.get).toHaveBeenCalledWith(`/ledger/entries?categoryId=${GYM.id}&limit=1`, expect.anything());
    expect(screen.getByText('删除分类“健身”？')).toBeTruthy();

    await fireEvent.press(screen.getByText('删除'));
    await screen.findByText('已删除分类“健身”。');
    expect(client.delete.mock.calls[0][0]).toBe(`/categories/${GYM.id}`);
    expect(client.delete.mock.calls[0][1].headers['Idempotency-Key']).toMatch(/^[a-f0-9]{48}$/);
    expect(screen.queryByLabelText('健身（自定义）')).toBeNull();

    // 删除后保存为未分类。
    client.post.mockResolvedValueOnce({ id: 'x' });
    await fireEvent.press(screen.getByLabelText('1'));
    await fireEvent.press(screen.getByText('保存'));
    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(1));
    expect(client.post.mock.calls[0][1]).toEqual({ amount: '1.00', direction: 'expense' });
  });

  it('选“保留”不删除', async () => {
    const { screen, client } = await setup();
    await fireEvent(screen.getByLabelText('健身（自定义）'), 'longPress');
    await screen.findByText('删除分类“健身”？');
    await fireEvent.press(screen.getByText('保留'));
    expect(client.delete).not.toHaveBeenCalled();
    expect(screen.getByLabelText('健身（自定义）')).toBeTruthy();
  });

  it('已有账目：显示笔数与处理办法，只能“知道了”', async () => {
    const { screen, client } = await setup(fakeSession(undefined, { [GYM.id]: 3 }));
    await fireEvent(screen.getByLabelText('健身（自定义）'), 'longPress');
    await screen.findByText('不能删除“健身”');
    expect(screen.getByText(/该分类下还有 3 笔账目。/)).toBeTruthy();
    expect(screen.queryByText('删除')).toBeNull();
    await fireEvent.press(screen.getByText('知道了'));
    expect(client.delete).not.toHaveBeenCalled();
    expect(screen.getByLabelText('健身（自定义）')).toBeTruthy();
  });

  it('确认期间新增了账目：服务端拒绝后改为“不能删除”并重新读取笔数', async () => {
    const session = fakeSession();
    const { screen, client } = await setup(session);
    client.delete.mockRejectedValueOnce(new ApiError('CATEGORY_IN_USE', 'x', 409));
    await fireEvent(screen.getByLabelText('健身（自定义）'), 'longPress');
    await screen.findByText('删除分类“健身”？');
    client.get.mockImplementation(async (path: string) => (path.startsWith('/ledger/entries')
      ? { items: [], nextCursor: null, totalCount: 1, totals: { income: '0.00', expense: '0.00', balance: '0.00' } }
      : [DINING, LIVING, ALLOWANCE, GYM]));
    await fireEvent.press(screen.getByText('删除'));
    await screen.findByText('不能删除“健身”');
    expect(screen.getByText(/该分类下还有 1 笔账目。/)).toBeTruthy();
  });

  it('删除结果未确认：再点“删除”复用同一请求标识；已不存在按已删除处理', async () => {
    const { screen, client } = await setup();
    client.delete
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'))
      .mockRejectedValueOnce(new ApiError('NOT_FOUND', 'x', 404));
    await fireEvent(screen.getByLabelText('健身（自定义）'), 'longPress');
    await screen.findByText('删除分类“健身”？');
    await fireEvent.press(screen.getByText('删除'));
    await screen.findByText(/分类可能已经删除/);
    await fireEvent.press(screen.getByText('删除'));
    await screen.findByText('已删除分类“健身”。');
    const key = (call: number) => client.delete.mock.calls[call][1].headers['Idempotency-Key'];
    expect(key(1)).toBe(key(0));
  });

  it('自定义分类提供无障碍“删除分类”操作', async () => {
    const { screen } = await setup();
    const cell = screen.getByLabelText('健身（自定义）');
    expect(cell.props.accessibilityActions).toEqual([{ name: 'longpress', label: '删除分类' }]);
    expect(screen.getByLabelText('餐饮').props.accessibilityActions).toBeUndefined();
    await fireEvent(cell, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } });
    await screen.findByText('删除分类“健身”？');
  });
});

describe('分类较多时区域内滚动', () => {
  const many = Array.from({ length: 12 }, (_, index) =>
    custom(String.fromCharCode(103 + index), `类${index}`, 'expense'));

  it('不超过两行时不滚动', async () => {
    const { screen } = await setup();
    const grid = screen.getByLabelText('分类（可选）');
    expect(grid.props.scrollEnabled).toBe(false);
  });

  it('超过两行时固定为两行半高度并在区域内滚动', async () => {
    const { screen } = await setup(fakeSession([DINING, LIVING, ...many]));
    await fireEvent(screen.getByLabelText('餐饮'), 'layout', { nativeEvent: { layout: { height: 60 } } });
    const grid = screen.getByLabelText('分类（可选）');
    expect(grid.props.scrollEnabled).toBe(true);
    const style = Array.isArray(grid.props.style) ? Object.assign({}, ...grid.props.style.flat().filter(Boolean)) : grid.props.style;
    expect(style.maxHeight).toBe(8 + 60 * 2.5 + 4 * 2);
    // “自定义”始终最后。
    const labels = screen.getAllByRole('button').map(node => node.props.accessibilityLabel as string);
    expect(labels.indexOf('自定义分类')).toBeGreaterThan(labels.indexOf('类11（自定义）'));
  });
});

describe('账单页同步', () => {
  it('删除筛选正使用的分类后重置为全部分类并刷新分类列表', async () => {
    const session = fakeSession([DINING, GYM]);
    const screen = await render(
      <SafeAreaProvider>
        <SessionProvider manager={session.manager}>
          <LedgerScreen
            navigation={{ navigate: jest.fn() } as never}
            route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
          />
        </SessionProvider>
      </SafeAreaProvider>,
    );
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，.*分类 全部分类$/ }));
    await fireEvent.press(await screen.findByLabelText('分类 全部分类'));
    await fireEvent.press(await screen.findByLabelText('健身'));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await screen.findByRole('button', { name: /^筛选，.*分类 健身$/ });
    const entryCalls = () => session.client.get.mock.calls.map(([path]) => path).filter(path => path.startsWith('/ledger/entries?'));
    await waitFor(() => expect(entryCalls().some(path => path.includes(`categoryId=${GYM.id}`))).toBe(true));
    const categoryCalls = () => session.client.get.mock.calls.filter(([path]) => path.startsWith('/categories')).length;
    const before = categoryCalls();
    const listed = entryCalls().length;

    session.setCategories([DINING]);
    await act(async () => { categoryEvents.emit({ userId: 'alice', deletedId: GYM.id }); });
    await screen.findByRole('button', { name: /^筛选，.*分类 全部分类$/ });
    await waitFor(() => expect(categoryCalls()).toBe(before + 1));
    await waitFor(() => expect(entryCalls().length).toBeGreaterThan(listed));
    expect(entryCalls().at(-1)).not.toContain('categoryId=');
  });

  it('其他用户的分类变更不影响当前账单页', async () => {
    const session = fakeSession([DINING, GYM]);
    await render(
      <SafeAreaProvider>
        <SessionProvider manager={session.manager}>
          <LedgerScreen
            navigation={{ navigate: jest.fn() } as never}
            route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
          />
        </SessionProvider>
      </SafeAreaProvider>,
    );
    await waitFor(() => expect(session.client.get.mock.calls.some(([path]) => path.startsWith('/categories'))).toBe(true));
    const before = session.client.get.mock.calls.length;
    await act(async () => { categoryEvents.emit({ userId: 'bob', deletedId: GYM.id }); });
    expect(session.client.get.mock.calls.filter(([path]) => path.startsWith('/categories')).length)
      .toBe(session.client.get.mock.calls.slice(0, before).filter(([path]) => path.startsWith('/categories')).length);
  });
});
