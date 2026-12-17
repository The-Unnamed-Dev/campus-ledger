import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, Animated } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { MotionProvider } from '../src/motion/MotionProvider';
import type { SessionManager } from '../src/auth/session';
import { ApiError } from '../src/api/client';
import { LedgerScreen } from '../src/screens/ledger/LedgerScreen';
import { businessToday, periodStart } from '../src/budgets/budget';
import { localDate, monthStart, monthTitle, rangeOf, shiftMonth } from '../src/screens/ledger/ledgerFormat';
import type { Category, CategoryShare, LedgerEntry, LedgerPage } from '../src/screens/ledger/ledgerApi';

// 用 useEffect 模拟导航焦点回调。
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => true,
  useFocusEffect: (effect: () => void) => {
    const runtime = jest.requireActual('react') as typeof import('react');
    runtime.useEffect(effect, [effect]);
  },
}));

const entry: LedgerEntry = {
  id: 'e'.repeat(32), amount: '18.00', direction: 'expense', categoryId: null,
  scene: 'takeout', source: 'manual', occurredOn: '2026-11-13',
  merchant: '三食堂', note: null, version: 1,
  createdAt: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-13T00:00:00.000Z',
};

let managerCount = 0;

function makeManager(
  entries: LedgerEntry[] = [entry],
  options: {
    failCalendar?: boolean;
    categories?: Category[];
    loadCategories?: () => Promise<Category[]>;
    waitForBudget?: Promise<void>;
    shareCategories?: CategoryShare['categories'];
    loadShare?: () => Promise<CategoryShare>;
    loadEntries?: (params: URLSearchParams) => LedgerPage | undefined;
  } = {},
) {
  // 用例跟随真实当月，避免在跨月/跨年时变成时间炸弹。
  const current = monthStart().slice(0, 7);
  const year = current.slice(0, 4);
  const todayIndex = Number(localDate().slice(8)) - 1;
  const daysIn = (month: string) => new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
  ).getUTCDate();
  const client = {
    get: jest.fn(async (path: string) => {
      const params = new URLSearchParams(path.split('?')[1]);
      if (path.startsWith('/ledger/entries/')) {
        return entries.find(item => path === `/ledger/entries/${item.id}`);
      }
      if (path.startsWith('/ledger/entries')) {
        return options.loadEntries?.(params) ?? {
          items: entries,
          nextCursor: null,
          totalCount: entries.length,
          totals: entries.length
            ? { income: '0.00', expense: '18.00', balance: '-18.00' }
            : { income: '0.00', expense: '0.00', balance: '0.00' },
        };
      }
      if (path.startsWith('/categories')) return options.loadCategories?.() ?? options.categories ?? [];
      if (path.startsWith('/budgets')) {
        if (options.waitForBudget) await options.waitForBudget;
        const start = /start=([0-9-]+)/.exec(path)?.[1] ?? periodStart('month', businessToday());
        return {
          period: 'month', start, end: '2099-12-31',
          // 当月未设置预算、历史月有预算，用来验证按所选月份读取。
          budget: start.slice(0, 7) === current ? null : { amount: '3000.00', version: 1 },
          progress: { spent: '18.00', remaining: null, ratioBps: null, overBudget: false },
        };
      }
      if (path.startsWith('/statistics/overview')) {
        const month = (/month=([0-9]{1,2})/.exec(path)?.[1] ?? current.slice(5, 7)).padStart(2, '0');
        const prefix = `${year}-${month}`;
        const days = daysIn(`${prefix}-01`);
        const onCurrent = prefix === current;
        return {
          period: 'month', year: Number(year), month: Number(month),
          start: `${prefix}-01`, endInclusive: `${prefix}-${String(days).padStart(2, '0')}`,
          granularity: 'day',
          totals: {
            income: '0.00',
            expense: onCurrent ? '18.00' : '0.00',
            balance: onCurrent ? '-18.00' : '0.00',
          },
          trend: Array.from({ length: days }, (_, index) => ({
            bucket: `${prefix}-${String(index + 1).padStart(2, '0')}`,
            income: '0.00',
            expense: onCurrent && index === todayIndex ? '18.00' : '0.00',
            balance: onCurrent && index === todayIndex ? '-18.00' : '0.00',
          })),
        };
      }
      if (path.startsWith('/statistics/categories')) {
        const direction = params.get('direction');
        if (direction === 'expense' && options.loadShare) return options.loadShare();
        const categories = direction === 'expense' ? options.shareCategories ?? [] : [];
        return {
          period: 'month', year: 2026, month: 11, start: '2026-11-01', endInclusive: '2026-11-30',
          direction, total: categories.length ? '18.00' : '0.00', categories,
        };
      }
      if (path.startsWith('/ledger/calendar')) {
        if (options.failCalendar) throw new ApiError('SERVICE_UNAVAILABLE', '日历暂时不可用');
        const month = /month=([0-9-]+)/.exec(path)?.[1] ?? current;
        return {
          month, filters: { from: null, to: null, direction: null },
          totals: { income: '0.00', expense: '18.00', balance: '-18.00' }, days: [],
        };
      }
      return {};
    }),
    post: jest.fn(), patch: jest.fn(), delete: jest.fn(),
  };
  let snapshot = { status: 'authenticated', userId: 'u' as string | null, pending: 0 };
  let session = new AbortController();
  const listeners = new Set<() => void>();
  return {
    baseUrl: `https://ledger-${++managerCount}.test`,
    scope: () => {
      const signal = session.signal;
      return { client, signal, current: () => !signal.aborted, token: 't' };
    },
    restore: jest.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => snapshot,
    get: client.get,
    switchUser: (userId: string | null) => {
      session.abort();
      session = new AbortController();
      snapshot = { ...snapshot, userId, status: userId ? 'authenticated' : 'anonymous' };
      listeners.forEach(listener => listener());
    },
  } as unknown as SessionManager & { get: typeof client.get; switchUser(userId: string | null): void };
}

async function view(
  entries?: LedgerEntry[],
  options: Parameters<typeof makeManager>[1] = {},
) {
  const manager = makeManager(entries, options);
  const queries = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <LedgerScreen
          navigation={{ navigate: jest.fn() } as never}
          route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
        />
      </SessionProvider>
    </SafeAreaProvider>,
  );
  return Object.assign(queries, { manager });
}

describe('账单明细', () => {
  const learning: Category = {
    id: 'c'.repeat(32), name: '学习', icon: 'study', direction: 'expense', isPreset: true,
    createdAt: entry.createdAt, updatedAt: entry.updatedAt,
  };

  it('明细和筛选卡片一起等待分类数据', async () => {
    let finishCategories!: (categories: Category[]) => void;
    const pending = new Promise<Category[]>(resolve => { finishCategories = resolve; });
    const screen = await view([{ ...entry, categoryId: learning.id }], { loadCategories: () => pending });
    expect(await screen.findByText('正在读取账单…')).toBeTruthy();
    await waitFor(() => expect(screen.manager.get.mock.calls.some(([path]) => path.startsWith('/ledger/entries?'))).toBe(true));
    expect(screen.queryByRole('header', { name: '账单' })).toBeNull();
    expect(screen.getByRole('button', { name: '首页' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^筛选，/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^三食堂，/ })).toBeNull();

    await act(async () => finishCategories([learning]));
    expect(await screen.findByRole('button', { name: /^三食堂，.*学习/ })).toBeTruthy();
    expect(screen.getByRole('header', { name: '账单' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^筛选，/ })).toBeTruthy();
    expect(screen.queryByText('正在读取账单…')).toBeNull();
  });

  it('从全部切到支出时保留匹配的分类，切到收入时清除该支出分类', async () => {
    const screen = await view(undefined, { categories: [learning] });
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await screen.findByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(await screen.findByRole('button', { name: '学习' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：支出' }));
    expect(await screen.findByRole('button', { name: '分类 学习' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`/ledger/entries\\?.*direction=expense&categoryId=${learning.id}(?:&|$)`)),
      expect.anything(),
    ));

    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：收入' }));
    expect(await screen.findByRole('button', { name: '分类 全部分类' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(/\/ledger\/entries\?.*&direction=income&limit=/), expect.anything(),
    ));
  });

  it('从收入切回全部时，同名分类仍选中原来的收入分类', async () => {
    const expense = { ...learning, name: '其他' };
    const income: Category = { ...expense, id: 'd'.repeat(32), direction: 'income' };
    const screen = await view(undefined, { categories: [expense, income] });
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await screen.findByRole('button', { name: '收支类型：收入' }));
    await fireEvent.press(screen.getByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(await screen.findByRole('button', { name: '其他' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：全部' }));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`/ledger/entries\\?[^&]+&to=[^&]+&categoryId=${income.id}(?:&|$)`)),
      expect.anything(),
    ));
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(screen.getByRole('button', { name: '分类 其他' }));
    expect((await screen.findByRole('button', { name: '其他' })).props.accessibilityState.selected).toBe(true);
  });

  it('无商户时用分类做标题，备注在副行显示一次', async () => {
    const screen = await view([
      { ...entry, merchant: null, note: '分类统计验收账目', categoryId: learning.id, scene: null },
    ], { categories: [learning] });
    const row = await screen.findByRole('button', { name: '学习，支出 ¥18.00，分类统计验收账目' });
    expect(row).toBeTruthy();
    expect(screen.getAllByText('学习')).toHaveLength(1);
    expect(screen.getAllByText('分类统计验收账目')).toHaveLength(1);
  });

  it('导入账目显示商户、分类和备注，来源在详情中展示', async () => {
    const screen = await view([
      { ...entry, merchant: '校内打印店', note: '讲义打印', categoryId: learning.id, scene: null, source: 'wechat' },
    ], { categories: [learning] });
    const row = await screen.findByRole('button', { name: '校内打印店，支出 ¥18.00，学习，讲义打印' });
    expect(screen.getAllByText('讲义打印')).toHaveLength(1);
    await fireEvent.press(row);
    expect(await screen.findByText('微信账单导入')).toBeTruthy();
  });

  it('展示接口返回的精确合计与分类、场景标签', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    expect(screen.getAllByText('支出 ¥18.00').length).toBeGreaterThan(0);
    expect(screen.getByText('三食堂')).toBeTruthy();
    expect(screen.getByText('未分类 · 外卖')).toBeTruthy();
    expect(screen.queryByText('手工记账')).toBeNull();
  });

  it('本月未记账时隐藏清除按钮，精简气泡但保留完整读屏标签', async () => {
    const screen = await view([]);
    await screen.findByText('本月还没有记账');
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
    expect(screen.getByText('共 0 笔')).toBeTruthy();
    expect(screen.getByText('本月 · 全部')).toBeTruthy();
    expect(screen.getByRole('button', { name: '筛选，时间段 本月，收支类型 全部收支，分类 全部分类' })).toBeTruthy();
  });

  it.each([
    ['明细', '时间段：今天', '今天 · 全部'],
    ['分类', '收支类型：收入', '本月 · 收入'],
  ])('%s筛选无结果时可清除并恢复本月空态', async (tab, option, summary) => {
    const screen = await view([]);
    await screen.findByText('本月还没有记账');
    if (tab === '分类') await fireEvent.press(screen.getByLabelText('账单视图：分类'));
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await screen.findByLabelText(option));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await screen.findByText('没有符合筛选条件的账单');
    expect(screen.getByText(summary)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '清除筛选' }));
    await screen.findByText('本月还没有记账');
    expect(screen.getByText('本月 · 全部')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
  });

  it('仅选择分类时气泡省略全部收支，清除后恢复默认空态', async () => {
    const screen = await view([], { categories: [learning] });
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await screen.findByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(await screen.findByRole('button', { name: '学习' }));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await screen.findByText('没有符合筛选条件的账单');
    expect(screen.getByText('本月 · 学习')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '清除筛选' }));
    await screen.findByText('本月还没有记账');
    expect(screen.getByText('本月 · 全部')).toBeTruthy();
  });

  it('筛选变化后重置列表并重新请求第一页', async () => {
    const manager = makeManager();
    const screen = await render(
      <SafeAreaProvider>
        <SessionProvider manager={manager}>
          <LedgerScreen
            navigation={{ navigate: jest.fn() } as never}
            route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
          />
        </SessionProvider>
      </SafeAreaProvider>,
    );
    await screen.findByText('共 1 笔');
    const before = (manager.scope().client.get as jest.Mock).mock.calls.length;
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await screen.findByLabelText('时间段：今天'));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => {
      expect((manager.scope().client.get as jest.Mock).mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('趋势默认展示每日视图、柱顶金额与未设置预算的提示', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');
    expect(screen.getByText('-¥18.00')).toBeTruthy();
    expect(screen.getByText('■ 每日支出')).toBeTruthy();
    // 当月未设置预算：不画日均线，也不给节奏结论。
    expect(screen.queryByText('■ 日均预算')).toBeNull();
    expect(screen.getByText('本月预算未设置')).toBeTruthy();
    expect(screen.getByLabelText(/支出每日金额/)).toBeTruthy();
  });

  it('切到累计视图只保留累计图例与终点数值', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');
    await fireEvent.press(screen.getByLabelText('趋势视图：累计'));
    expect(screen.getByText(/● 累计支出/)).toBeTruthy();
    expect(screen.getByLabelText(/累计 ¥18\.00/)).toBeTruthy();
    expect(screen.queryByText('■ 每日支出')).toBeNull();
  });
});

describe('账单趋势', () => {
  const renderWith = (manager: SessionManager) => render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <LedgerScreen
          navigation={{ navigate: jest.fn() } as never}
          route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
        />
      </SessionProvider>
    </SafeAreaProvider>,
  );

  it('趋势汇总和月历等待预算请求结束后一起出现', async () => {
    let finishBudget!: () => void;
    const waitForBudget = new Promise<void>(resolve => { finishBudget = resolve; });
    const screen = await view(undefined, { waitForBudget });
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    expect(await screen.findByText('正在读取统计…')).toBeTruthy();
    await waitFor(() => expect(screen.manager.get.mock.calls.some(([path]) => path.startsWith('/ledger/calendar?'))).toBe(true));
    const title = monthTitle(monthStart());
    expect(screen.queryByRole('header', { name: title })).toBeNull();
    expect(screen.queryByText('结余')).toBeNull();

    await act(async () => finishBudget());
    expect(await screen.findByText('结余')).toBeTruthy();
    expect(screen.getAllByRole('header', { name: title })).toHaveLength(2);
    expect(screen.queryByText('正在读取统计…')).toBeNull();
  });

  it('切到上个月后按整月读取该月统计与预算，文案随月份切换', async () => {
    const manager = makeManager();
    const screen = await renderWith(manager);
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');

    const previous = shiftMonth(`${monthStart().slice(0, 7)}-01`, -1).slice(0, 7);
    await fireEvent.press(screen.getByLabelText('趋势上个月'));
    await screen.findByText(`${monthTitle(`${previous}-01`)}还没有记账`);

    const paths = (manager.scope().client.get as jest.Mock).mock.calls
      .map((call: unknown[]) => String(call[0]));
    expect(paths.some(path => path.includes('/statistics/overview')
      && path.includes(`month=${previous.slice(5, 7)}`))).toBe(true);
    expect(paths.some(path => path.includes('/budgets') && path.includes(`start=${previous}-01`))).toBe(true);
  });

  it('当前月不允许翻到未来月', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');
    expect(screen.getByLabelText('趋势下个月').props.accessibilityState.disabled).toBe(true);
  });

  it('日历读取失败不影响趋势与汇总', async () => {
    const screen = await view(undefined, { failCalendar: true });
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');
    expect(screen.getAllByText('¥18.00').length).toBeGreaterThan(0);
    expect(screen.getByText('服务暂时不可用，请稍后重试')).toBeTruthy();
  });

  it('切到年视图按整年请求统计，并隐藏按月日历与预算节奏', async () => {
    const manager = makeManager();
    const screen = await renderWith(manager);
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');

    await fireEvent.press(screen.getByLabelText('趋势周期：按年'));
    await screen.findByText(/预算节奏仅按月视图计算/);

    const paths = (manager.scope().client.get as jest.Mock).mock.calls
      .map((call: unknown[]) => String(call[0]));
    expect(paths.some(path => path.includes('/statistics/overview')
      && path.includes('period=year'))).toBe(true);

    const monthLabel = monthTitle(`${monthStart().slice(0, 7)}-01`);
    expect(screen.queryAllByText(monthLabel).length).toBe(0);
  });
});

describe('账单分类页签', () => {
  const row = { categoryId: 'a'.repeat(32), name: '餐饮', amount: '18.00', shareBps: 10000 };
  const result = (categories: CategoryShare['categories'] = [row]): CategoryShare => ({
    period: 'month', year: 2026, month: 11, start: '2026-11-01', endInclusive: '2026-11-30',
    direction: 'expense', total: categories.length ? '18.00' : '0.00', categories,
  });

  it('默认按本月全部收支统计，空结果显示提示', async () => {
    const screen = await view();
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect((await screen.findByText('本月还没有记账')).props.accessibilityLiveRegion).toBe('polite');
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
    for (const direction of ['expense', 'income']) {
      expect(screen.manager.get.mock.calls.some(([path]) =>
        path.startsWith('/statistics/categories?') && path.includes('period=month') && path.includes(`direction=${direction}`),
      )).toBe(true);
    }
  });

  it('分类继承明细的已应用筛选，返回时清除下钻分类', async () => {
    const today = rangeOf('today');
    const refund: Category = {
      id: 'b'.repeat(32), name: '退款', direction: 'income', icon: 'refund', isPreset: true,
      createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    };
    const screen = await view(undefined, {
      categories: [refund],
      loadEntries: params => {
        if (params.get('from') !== today.from || params.get('to') !== today.toExclusive) return;
        const nextPage = params.has('cursor');
        if (params.get('limit') === '100' && params.get('direction') === 'expense') {
          return {
            items: [{ ...entry, id: nextPage ? 'f'.repeat(32) : entry.id, amount: nextPage ? '8.00' : '18.00' }],
            nextCursor: nextPage ? null : 'page-two',
            totalCount: 2,
            totals: { income: '0.00', expense: '26.00', balance: '-26.00' },
          };
        }
        if (params.get('limit') === '1' && params.get('direction') === 'income' && params.get('categoryId') === refund.id) {
          return {
            items: [{ ...entry, amount: '10.00', direction: 'income', categoryId: refund.id }],
            nextCursor: 'more-refunds',
            totalCount: 2,
            totals: { income: '42.00', expense: '0.00', balance: '42.00' },
          };
        }
      },
    });
    const classification = await screen.findByRole('button', { name: '自动分类' });
    await fireEvent.press(classification);
    expect(await screen.findByRole('header', { name: '自动分类' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '关闭' }));
    await fireEvent.press(await screen.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(screen.getByRole('button', { name: '时间段：今天' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：支出' }));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(screen.getByRole('button', { name: '筛选，时间段 今天，收支类型 支出，分类 全部分类' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '自动分类' })).toBeNull();
    await fireEvent.press(await screen.findByRole('button', { name: '未分类 ¥26.00，占比 100%' }));
    await waitFor(() => expect(screen.manager.get.mock.calls.some(([path]) =>
      path.startsWith('/ledger/entries?') && path.includes(`from=${today.from}`) &&
        path.includes('direction=expense') && path.includes('categoryId=uncategorized'),
    )).toBe(true));
    expect(screen.getByRole('button', { name: '筛选，时间段 今天，收支类型 支出，分类 未分类' })).toBeTruthy();
    await fireEvent.press(await screen.findByRole('button', { name: '返回分类' }));
    expect(await screen.findByRole('button', { name: '未分类 ¥26.00，占比 100%' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '筛选，时间段 今天，收支类型 支出，分类 全部分类' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '返回分类' })).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：收入' }));
    await fireEvent.press(screen.getByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(screen.getByRole('button', { name: '退款' }));
    await fireEvent.press(screen.getByRole('button', { name: '应用筛选' }));
    expect(await screen.findByRole('button', { name: '退款 ¥42.00，占比 100%' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /未分类 ¥26\.00/ })).toBeNull();
    await fireEvent.press(screen.getByLabelText('账单视图：明细'));
    expect(screen.getByRole('button', { name: '筛选，时间段 今天，收支类型 收入，分类 退款' })).toBeTruthy();
    expect(screen.getByText('今天 · 收入 · 退款')).toBeTruthy();
  });

  it('旧服务 404 隐藏分类入口，返回明细并提示不可用', async () => {
    const screen = await view(undefined, {
      loadShare: async () => { throw new ApiError('NOT_FOUND', '旧实例没有统计接口', 404); },
    });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('当前服务暂不支持分类统计')).toBeTruthy();
    expect(screen.getByLabelText('账单视图：明细').props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.queryByLabelText('账单视图：分类')).toBeNull();
    expect(screen.queryByText('没有符合筛选条件的账单')).toBeNull();
    expect(screen.queryByText('账目不存在或已删除')).toBeNull();
  });

  it('503 可重试，异常期间不显示真实空月文案', async () => {
    const loadShare = jest.fn<Promise<CategoryShare>, []>()
      .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', '查询失败', 503))
      .mockResolvedValueOnce(result());
    const screen = await view(undefined, { loadShare });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('服务暂时不可用，请稍后重试')).toBeTruthy();
    expect(screen.queryByText('没有符合筛选条件的账单')).toBeNull();
    await fireEvent.press(await screen.findByRole('button', { name: '重试' }));
    expect(await screen.findByRole('button', { name: /餐饮 .*占比 100%/ })).toBeTruthy();
    expect(loadShare).toHaveBeenCalledTimes(2);
  });

  it('切换账户后丢弃旧账户的迟到响应', async () => {
    let resolveOld!: (data: CategoryShare) => void;
    const loadShare = jest.fn<Promise<CategoryShare>, []>()
      .mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(result([{ ...row, name: '新账号账目' }]));
    const screen = await view(undefined, { loadShare });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('正在读取分类统计…')).toBeTruthy();
    await act(async () => screen.manager.switchUser('new-user'));
    expect(await screen.findByRole('button', { name: /新账号账目/ })).toBeTruthy();
    await act(async () => resolveOld(result([{ ...row, name: '旧账号账目' }])));
    expect(screen.queryByRole('button', { name: /旧账号账目/ })).toBeNull();
    expect(screen.getByRole('button', { name: /新账号账目/ })).toBeTruthy();
  });

  it('同一账户再次打开分类时丢弃早先请求的迟到错误', async () => {
    let rejectOld!: (error: ApiError) => void;
    const loadShare = jest.fn<Promise<CategoryShare>, []>()
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce(result());
    const screen = await view(undefined, { loadShare });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    await waitFor(() => expect(loadShare).toHaveBeenCalledTimes(1));
    await fireEvent.press(screen.getByLabelText('账单视图：明细'));
    await fireEvent.press(screen.getByLabelText('账单视图：分类'));
    expect(await screen.findByRole('button', { name: /餐饮 .*占比 100%/ })).toBeTruthy();
    await act(async () => rejectOld(new ApiError('NOT_FOUND', '迟到的旧请求', 404)));
    expect(screen.getByRole('button', { name: /餐饮 .*占比 100%/ })).toBeTruthy();
    expect(screen.queryByText('当前服务暂不支持分类统计')).toBeNull();
  });

  it('401 触发会话失效后不再展示原账目或重试错误', async () => {
    let rejectLatest!: (error: ApiError) => void;
    const loadShare = jest.fn<Promise<CategoryShare>, []>()
      .mockResolvedValueOnce(result())
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectLatest = reject; }));
    const screen = await view(undefined, { loadShare });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByRole('button', { name: /餐饮 .*占比 100%/ })).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('账单视图：明细'));
    await fireEvent.press(screen.getByLabelText('账单视图：分类'));
    await waitFor(() => expect(loadShare).toHaveBeenCalledTimes(2));
    await act(async () => {
      screen.manager.switchUser(null);
      rejectLatest(new ApiError('UNAUTHORIZED', '会话失效', 401));
    });
    expect(screen.queryByRole('button', { name: /餐饮 .*占比 100%/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it.each([false, true])('条形长度使用同一个四舍五入后的总支出占比（移除动画=%s）', async reduced => {
    // 7594 bps = 75.94%：向下取整得 75，四舍五入得 76。#77 要求四舍五入，
    // 因此这条断言能区分两种实现，不会两种都通过。
    const manager = makeManager([entry], {
      shareCategories: [
        { categoryId: 'a'.repeat(32), name: '餐饮', amount: '13.67', shareBps: 7594 },
        { categoryId: null, name: null, amount: '4.33', shareBps: 2405 },
      ],
    });
    const preference = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
    const timing = jest.spyOn(Animated, 'timing');
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');
    const screen = await render(
      <SafeAreaProvider>
        <MotionProvider>
          <SessionProvider manager={manager}>
            <LedgerScreen
              navigation={{ navigate: jest.fn() } as never}
              route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
            />
          </SessionProvider>
        </MotionProvider>
      </SafeAreaProvider>,
    );
    try {
      await screen.findByText('共 1 笔');
      await fireEvent.press(await screen.findByLabelText('账单视图：分类'));

      await screen.findByText('餐饮');
      expect(screen.getByLabelText(/餐饮 .*占比 76%/)).toBeTruthy();
      expect(screen.queryByLabelText(/餐饮 .*占比 75%/)).toBeNull();
      expect(screen.getByLabelText(/未分类 .*占比 24%/)).toBeTruthy();
      if (reduced) {
        // 移除动画：直接显示最终长度，不启动生长动画。
        expect(setValue).toHaveBeenCalledWith(76);
        expect(setValue).toHaveBeenCalledWith(24);
        expect(timing).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 76 })));
        expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 24 }));
      }
    } finally {
      // 卸载会停止仍在进行的生长动画，避免测试结束后继续逐帧更新。
      await act(async () => { screen.unmount(); });
      timing.mockRestore();
      setValue.mockRestore();
      preference.mockRestore();
    }
  });
});
