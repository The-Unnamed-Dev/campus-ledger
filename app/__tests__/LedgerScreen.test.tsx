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
import { localDate, monthStart, monthTitle, shiftMonth } from '../src/screens/ledger/ledgerFormat';
import type { Category, CategoryShare, LedgerEntry } from '../src/screens/ledger/ledgerApi';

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

function makeManager(
  entries: LedgerEntry[] = [entry],
  options: {
    failCalendar?: boolean;
    categories?: Category[];
    shareCategories?: CategoryShare['categories'];
    loadShare?: () => Promise<CategoryShare>;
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
      if (path.startsWith('/ledger/entries')) {
        return {
          items: entries,
          nextCursor: null,
          totalCount: entries.length,
          totals: entries.length
            ? { income: '0.00', expense: '18.00', balance: '-18.00' }
            : { income: '0.00', expense: '0.00', balance: '0.00' },
        };
      }
      if (path.startsWith('/categories')) return options.categories ?? [];
      if (path.startsWith('/budgets')) {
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
        if (options.loadShare) return options.loadShare();
        return {
          period: 'month', year: 2026, month: 11, start: '2026-11-01', endInclusive: '2026-11-30',
          direction: 'expense', total: options.shareCategories?.length ? '18.00' : '0.00',
          categories: options.shareCategories ?? [],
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
  const listeners = new Set<() => void>();
  return {
    scope: () => {
      const user = snapshot.userId;
      return { client, signal: new AbortController().signal, current: () => user === snapshot.userId, token: 't' };
    },
    restore: jest.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => snapshot,
    get: client.get,
    switchUser: (userId: string | null) => {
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

  it('从全部切到支出时保留匹配的分类，切到收入时清除该支出分类', async () => {
    const screen = await view(undefined, { categories: [learning] });
    await fireEvent.press(await screen.findByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(await screen.findByRole('button', { name: '学习' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：支出' }));
    expect(await screen.findByRole('button', { name: '分类 学习' })).toBeTruthy();
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`/ledger/entries\\?.*direction=expense&categoryId=${learning.id}(?:&|$)`)),
      expect.anything(),
    ));

    await fireEvent.press(screen.getByRole('button', { name: '收支类型：收入' }));
    expect(await screen.findByRole('button', { name: '分类 全部分类' })).toBeTruthy();
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(/\/ledger\/entries\?.*&direction=income&limit=/), expect.anything(),
    ));
  });

  it('从收入切回全部时，同名分类仍选中原来的收入分类', async () => {
    const expense = { ...learning, name: '其他' };
    const income: Category = { ...expense, id: 'd'.repeat(32), direction: 'income' };
    const screen = await view(undefined, { categories: [expense, income] });
    await fireEvent.press(await screen.findByRole('button', { name: '收支类型：收入' }));
    await fireEvent.press(screen.getByRole('button', { name: '分类 全部分类' }));
    await fireEvent.press(await screen.findByRole('button', { name: '其他' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：全部' }));
    await waitFor(() => expect(screen.manager.get).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`/ledger/entries\\?[^&]+&to=[^&]+&categoryId=${income.id}(?:&|$)`)),
      expect.anything(),
    ));
    await fireEvent.press(screen.getByRole('button', { name: '分类 其他' }));
    expect((await screen.findByRole('button', { name: '其他' })).props.accessibilityState.selected).toBe(true);
  });

  it('无商户时用分类做标题，备注在副行显示一次', async () => {
    const screen = await view([
      { ...entry, merchant: null, note: '分类统计验收账目', categoryId: learning.id, scene: null },
    ], { categories: [learning] });
    const row = await screen.findByRole('button', { name: '学习，支出 ¥18.00，手工记账，分类统计验收账目' });
    expect(row).toBeTruthy();
    expect(screen.getAllByText('学习')).toHaveLength(1);
    expect(screen.getAllByText('分类统计验收账目')).toHaveLength(1);
  });

  it('导入账目有商户时保留商户标题，副行包含分类、来源和备注', async () => {
    const screen = await view([
      { ...entry, merchant: '校内打印店', note: '讲义打印', categoryId: learning.id, scene: null, source: 'wechat' },
    ], { categories: [learning] });
    expect(await screen.findByRole('button', { name: '校内打印店，支出 ¥18.00，学习，导入，讲义打印' })).toBeTruthy();
    expect(screen.getAllByText('讲义打印')).toHaveLength(1);
  });

  it('展示接口返回的精确合计与分类/来源/场景标签', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    expect(screen.getAllByText('支出 ¥18.00').length).toBeGreaterThan(0);
    expect(screen.getByText('三食堂')).toBeTruthy();
    expect(screen.getByText('未分类 · 外卖')).toBeTruthy();
    expect(screen.getByText('手工记账')).toBeTruthy();
  });

  it('空结果显示空态和清除筛选', async () => {
    const screen = await view([]);
    await screen.findByText('没有符合条件的账单');
    expect(screen.getByLabelText('清除筛选')).toBeTruthy();
    expect(screen.getByText('共 0 笔')).toBeTruthy();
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
    await fireEvent.press(await screen.findByLabelText('时间段：今天'));
    await waitFor(() => {
      expect((manager.scope().client.get as jest.Mock).mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('趋势默认展示每日视图、柱顶金额与未设置预算的提示', async () => {
    const screen = await view();
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');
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

  it('切到上个月后按整月读取该月统计与预算，文案随月份切换', async () => {
    const manager = makeManager();
    const screen = await renderWith(manager);
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：趋势'));
    await screen.findByText('结余');

    const previous = shiftMonth(`${monthStart().slice(0, 7)}-01`, -1).slice(0, 7);
    await fireEvent.press(screen.getByLabelText('趋势上个月'));
    expect(screen.getAllByText(monthTitle(`${previous}-01`)).length).toBeGreaterThan(0);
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

  it('用本月支出接口展示空月', async () => {
    const screen = await view();
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('本月还没有支出记录')).toBeTruthy();
    expect(screen.manager.get.mock.calls.some(([path]) =>
      path.startsWith('/statistics/categories?') && path.includes('period=month') && path.includes('direction=expense'),
    )).toBe(true);
  });

  it('从未分类进入本月支出明细，并可回到分类页签', async () => {
    const screen = await view(undefined, { shareCategories: [{ ...row, categoryId: null, name: null }] });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    await fireEvent.press(await screen.findByRole('button', { name: /未分类 .*占比 100%/ }));
    await waitFor(() => expect(screen.manager.get.mock.calls.some(([path]) =>
      path.startsWith('/ledger/entries?') && path.includes('direction=expense') && path.includes('categoryId=uncategorized'),
    )).toBe(true));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：全部' }));
    await fireEvent.press(screen.getByRole('button', { name: '收支类型：支出' }));
    expect(await screen.findByRole('button', { name: '分类 未分类' })).toBeTruthy();
    await fireEvent.press(await screen.findByRole('button', { name: '返回分类' }));
    expect(await screen.findByRole('button', { name: /未分类 .*占比 100%/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '返回分类' })).toBeNull();
  });

  it('旧服务 404 隐藏分类入口，返回明细并提示不可用', async () => {
    const screen = await view(undefined, {
      loadShare: async () => { throw new ApiError('NOT_FOUND', '旧实例没有统计接口', 404); },
    });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('当前服务暂不支持分类统计')).toBeTruthy();
    expect(screen.getByLabelText('账单视图：明细').props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.queryByLabelText('账单视图：分类')).toBeNull();
    expect(screen.queryByText('本月还没有支出记录')).toBeNull();
    expect(screen.queryByText('账目不存在或已删除')).toBeNull();
  });

  it('503 可重试，异常期间不显示真实空月文案', async () => {
    const loadShare = jest.fn<Promise<CategoryShare>, []>()
      .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', '查询失败', 503))
      .mockResolvedValueOnce(result());
    const screen = await view(undefined, { loadShare });
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));
    expect(await screen.findByText('服务暂时不可用，请稍后重试')).toBeTruthy();
    expect(screen.queryByText('本月还没有支出记录')).toBeNull();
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
