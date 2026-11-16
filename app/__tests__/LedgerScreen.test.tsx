import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { ApiError } from '../src/api/client';
import { LedgerScreen } from '../src/screens/ledger/LedgerScreen';
import { businessToday, periodStart } from '../src/budgets/budget';
import { localDate, monthStart, monthTitle, shiftMonth } from '../src/screens/ledger/ledgerFormat';
import type { LedgerEntry } from '../src/screens/ledger/ledgerApi';

// 账单页只用 useFocusEffect，不需要真实导航器；用 useEffect 模拟焦点回调。
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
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
    shareCategories?: { categoryId: string | null; name: string | null; amount: string; shareBps: number }[];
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
      if (path.startsWith('/categories')) return [];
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
        return {
          period: 'month', year: 2026, month: 11, start: '2026-11-01', endInclusive: '2026-11-30',
          direction: 'expense', total: '18.00', categories: options.shareCategories ?? [],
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
  const snapshot = { status: 'authenticated' as const, userId: 'u', pending: 0 };
  return {
    scope: () => ({ client, signal: new AbortController().signal, current: () => true, token: 't' }),
    restore: jest.fn(async () => undefined),
    subscribe: jest.fn(() => () => undefined),
    snapshot: () => snapshot,
  } as unknown as SessionManager;
}

function view(
  entries?: LedgerEntry[],
  options: Parameters<typeof makeManager>[1] = {},
) {
  return render(
    <SafeAreaProvider>
      <SessionProvider manager={makeManager(entries, options)}>
        <LedgerScreen
          navigation={{ navigate: jest.fn() } as never}
          route={{ key: 'Ledger', name: 'Ledger', params: undefined } as never}
        />
      </SessionProvider>
    </SafeAreaProvider>,
  );
}

describe('账单明细', () => {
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

  it('百分比按 shareBps / 100 四舍五入，不是向下取整', async () => {
    // 7594 bps = 75.94%：向下取整得 75，四舍五入得 76。#77 要求四舍五入，
    // 因此这条断言能区分两种实现，不会两种都通过。
    const manager = makeManager([entry], {
      shareCategories: [
        { categoryId: 'a'.repeat(32), name: '餐饮', amount: '13.67', shareBps: 7594 },
        { categoryId: null, name: null, amount: '4.33', shareBps: 2405 },
      ],
    });
    const screen = await renderWith(manager);
    await screen.findByText('共 1 笔');
    await fireEvent.press(await screen.findByLabelText('账单视图：分类'));

    await screen.findByText('餐饮');
    expect(screen.getByLabelText(/餐饮 .*占比 76%/)).toBeTruthy();
    expect(screen.queryByLabelText(/餐饮 .*占比 75%/)).toBeNull();
    // 未分类 2405 bps = 24.05%，两种取整都得 24，用来确认不是整体偏移。
    expect(screen.getByLabelText(/未分类 .*占比 24%/)).toBeTruthy();
  });
});
