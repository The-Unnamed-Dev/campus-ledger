import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { clearAvatarCache } from '../src/screens/account/profileState';
import { RootNavigator } from '../src/navigation/RootNavigator';
import { businessToday, periodStart } from '../src/budgets/budget';

jest.mock('../src/auth/registrationMode', () => ({
  directRegistrationEnabled: jest.fn(() => true),
}));

type Budget = { amount: string; version: number };
type Allocation = { planned: string; remaining: string | null; ratioBps: number | null; overBudget: boolean };
type Progress = {
  spent: string; remaining: string | null; ratioBps: number | null; overBudget: boolean; allocation?: Allocation;
};
type Reply = { status: number; data?: unknown; code?: string };
type Call = [string, RequestInit];

const MONTH = periodStart('month', businessToday());
const WEEK = periodStart('week', businessToday());

function reply({ status, data, code }: Reply) {
  return {
    status,
    ok: status < 300,
    json: async () => ({ data }),
    text: async () => JSON.stringify({ error: { code: code ?? 'HTTP_ERROR', message: 'safe' } }),
  };
}

function nextDay(date: string, days: number) {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + days * 86400000).toISOString().slice(0, 10);
}

async function setup(initial: {
  month?: Budget; week?: Budget; spent?: Partial<Record<'month' | 'week', string>>;
  planned?: Partial<Record<'month' | 'week', string>>; omitAllocation?: boolean;
} = {}) {
  let vault = {
    active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() },
    revocations: [],
    changes: [],
  };
  const budgets: Record<string, Budget | null> = {
    [`month:${MONTH}`]: initial.month ?? null,
    [`week:${WEEK}`]: initial.week ?? null,
  };
  const spent = { month: '0.00', week: '0.00', ...initial.spent };
  const planned = { month: '0.00', week: '0.00', ...initial.planned };
  const queue: { get: (Reply | (() => Promise<Reply>))[]; put: (Reply | (() => Promise<Reply>))[] } = { get: [], put: [] };
  const progressOf = (period: 'month' | 'week', budget: Budget | null, includePlanned: boolean): Progress => {
    const cents = (v: string) => Math.round(Number(v) * 100);
    const s = cents(spent[period]);
    const p = includePlanned ? cents(planned[period]) : 0;
    if (!budget) {
      return {
        spent: spent[period], remaining: null, ratioBps: null, overBudget: false,
        ...(includePlanned
          ? { allocation: { planned: planned[period], remaining: null, ratioBps: null, overBudget: false } }
          : {}),
      };
    }
    const b = cents(budget.amount);
    const progress: Progress = {
      spent: spent[period],
      remaining: ((b - s) / 100).toFixed(2),
      ratioBps: b === 0 ? null : Math.min(1000000, Math.floor((s * 10000) / b)),
      overBudget: s > b,
    };
    if (includePlanned) {
      const occupied = s + p;
      progress.allocation = {
        planned: planned[period],
        remaining: ((b - occupied) / 100).toFixed(2),
        ratioBps: b === 0 ? null : Math.min(1000000, Math.floor((occupied * 10000) / b)),
        overBudget: occupied > b,
      };
    }
    return progress;
  };
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/auth/me')) {
      return reply({ status: 200, data: { userId: 'person' } });
    }
    if (url.endsWith('/auth/logout')) {
      return reply({ status: 200, data: {} });
    }
    if (url.endsWith('/game/builds/sync')) {
      return reply({ status: 503, code: 'GAME_UNAVAILABLE' });
    }
    if (url.endsWith('/users/me')) {
      return reply({
        status: 200,
        data: { userId: 'person', account: 'student', nickname: null, school: null, grade: null, version: 1, avatarUrl: null },
      });
    }
    if (url.includes('/budgets')) {
      if (init?.method === 'PUT') {
        const forced = queue.put.shift();
        if (forced) {
          return reply(typeof forced === 'function' ? await forced() : forced);
        }
        const body = JSON.parse(init.body as string);
        const key = `${body.period}:${body.start}`;
        const current = budgets[key];
        if ((current?.version ?? 0) !== body.expectedVersion) {
          return reply({ status: 409, code: 'BUDGET_VERSION_CONFLICT' });
        }
        budgets[key] = { amount: Number(body.amount).toFixed(2), version: body.expectedVersion + 1 };
        return reply({
          status: 200,
          data: { period: body.period, start: body.start, end: body.start, budget: budgets[key] },
        });
      }
      const forced = queue.get.shift();
      if (forced) {
        return reply(typeof forced === 'function' ? await forced() : forced);
      }
      const query = new URL(url).searchParams;
      const period = query.get('period') as 'month' | 'week';
      const start = query.get('start') as string;
      const budget = budgets[`${period}:${start}`] ?? null;
      // 服务端只在月查询且请求头恰好为 true 时附带 allocation。
      const header = new Headers(init?.headers as unknown as Record<string, string> | undefined).get('x-budget-include-planned');
      const includePlanned = period === 'month' && header === 'true' && !initial.omitAllocation;
      return reply({
        status: 200,
        data: {
          period,
          start,
          end: period === 'week' ? nextDay(start, 7) : `${start.slice(0, 5)}${String(Number(start.slice(5, 7)) % 12 + 1).padStart(2, '0')}-01`,
          budget,
          progress: progressOf(period, budget, includePlanned),
        },
      });
    }
    return reply({ status: 200, data: {} });
  });
  const manager = new SessionManager(
    'https://api.example.com',
    { read: async () => vault, write: async value => { vault = value as typeof vault; } },
    http as unknown as typeof fetch,
  );
  const view = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <NavigationContainer>
          <RootNavigator />
        </NavigationContainer>
      </SessionProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() => expect(view.getByRole('button', { name: '编辑个人资料' })).toBeTruthy());
  await view.findByRole('button', { name: '预算周期：月' });
  const calls = () => http.mock.calls as unknown as Call[];
  return {
    view,
    http,
    manager,
    budgets,
    spent,
    queue,
    gets: () => calls().filter(([url, init]) => url.includes('/budgets') && (init?.method ?? 'GET') === 'GET'),
    puts: () => calls().filter(([url, init]) => url.includes('/budgets') && init?.method === 'PUT'),
  };
}

const key = (call: Call) => (call[1].headers as Headers).get('Idempotency-Key');

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true;
});
beforeEach(() => {
  jest.clearAllMocks();
  clearAvatarCache();
});

test('读取当前月预算：按上海业务日请求本人周期，展示剩余、进度、已用和状态', async () => {
  const { view, gets } = await setup({ month: { amount: '1500.00', version: 2 }, spent: { month: '420.50' } });
  await waitFor(() => expect(view.getByText('¥1,079.50')).toBeTruthy());
  expect(gets()[0][0]).toContain(`/budgets?period=month&start=${MONTH}`);
  expect(view.getByText(/ \/ ¥1,500\.00/)).toBeTruthy();
  // #104：月查询带请求头，能力可用时按「支出 + 计划」展示预算占用（此处无计划，等于实际支出比例）。
  expect(view.getByText('已支出 ¥420.50 · 预算占用 28.0%')).toBeTruthy();
  expect(view.getByText('状态良好')).toBeTruthy();
  const bar = view.getByRole('progressbar');
  // #104 起进度条语义改为「已用」：已支出在前、计划占用在后，剩余留作轨道。
  expect(bar.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 28 });
  expect(view.getByRole('button', { name: '调整预算' })).toBeTruthy();
});

test.each([
  ['预算偏紧', { amount: '100.00', version: 1 }, '85.00', '¥15.00', '85.0%'],
  ['已用满', { amount: '100.00', version: 1 }, '100.00', '¥0.00', '100.0%'],
  ['已超支', { amount: '100.00', version: 1 }, '120.00', '-¥20.00', '120.0%'],
])('%s 状态有文字说明，不只靠颜色', async (status, month, spentValue, left, percent) => {
  const { view } = await setup({ month, spent: { month: spentValue } });
  await waitFor(() => expect(view.getByText(status)).toBeTruthy());
  expect(view.getByText(left)).toBeTruthy();
  expect(view.getByText(`已支出 ¥${spentValue} · 预算占用 ${percent}`)).toBeTruthy();
});

test('0 元预算属于已设置：不显示比例，无支出时为已用满', async () => {
  const { view } = await setup({ month: { amount: '0.00', version: 1 } });
  await waitFor(() => expect(view.getByText('已用满')).toBeTruthy());
  expect(view.queryByText('未设置')).toBeNull();
  expect(view.queryByRole('progressbar')).toBeNull();
  expect(view.getByText('已支出 ¥0.00')).toBeTruthy();
});

test('未设置预算仍显示周期已支出，不用 0 元代替预算', async () => {
  const { view } = await setup({ spent: { month: '42.00' } });
  await waitFor(() => expect(view.getByText('未设置')).toBeTruthy());
  expect(view.getByText(/本月已支出 ¥42\.00/)).toBeTruthy();
  expect(view.queryByRole('progressbar')).toBeNull();
});

test('月预算带计划占用：请求头齐全时展示已支出、计划占用与预算占用', async () => {
  const { view, gets } = await setup({
    month: { amount: '1500.00', version: 1 },
    spent: { month: '420.50' },
    planned: { month: '299.00' },
  });
  await waitFor(() => expect(view.getByText(/预算占用 47\.9%/)).toBeTruthy());
  // 已支出与实际支出余量保持原口径，计划占用单独说明。
  expect(view.getByText(/已支出 ¥420\.50 · 计划占用 ¥299\.00 · 预算占用 47\.9%/)).toBeTruthy();
  expect(view.getByText('¥780.50')).toBeTruthy();
  const month = gets().find(([url]) => url.includes('period=month'));
  expect(new Headers(month?.[1].headers as unknown as Record<string, string>).get('x-budget-include-planned')).toBe('true');
  // 周查询不请求计划占用。
  const week = gets().find(([url]) => url.includes('period=week'));
  expect(new Headers(week?.[1].headers as unknown as Record<string, string>).get('x-budget-include-planned')).toBeNull();
});

test('服务不返回 allocation 时退回实际支出口径，不显示计划占用', async () => {
  const { view } = await setup({
    month: { amount: '1500.00', version: 1 },
    spent: { month: '420.50' },
    planned: { month: '299.00' },
    omitAllocation: true,
  });
  await waitFor(() => expect(view.getByText('已用 ¥420.50 · 28.0%')).toBeTruthy());
  expect(view.queryByText(/计划占用/)).toBeNull();
  expect(view.getByText('¥1,079.50')).toBeTruthy();
});

test('切换到周：请求本周起点，周与月分别显示、互不影响', async () => {
  const { view, gets } = await setup({ month: { amount: '1500.00', version: 1 }, week: { amount: '200.00', version: 1 }, spent: { week: '71.00' } });
  await waitFor(() => expect(view.getByText('¥1,500.00')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await waitFor(() => expect(view.getByText('¥129.00')).toBeTruthy());
  expect(gets().some(([url]) => url.includes(`period=week&start=${WEEK}`))).toBe(true);
  expect(view.getByText('本周预算剩余')).toBeTruthy();
});

test('读取失败显示不可用并可重试，不显示为零支出', async () => {
  const { view, queue } = await setup({ month: { amount: '1500.00', version: 1 } });
  await waitFor(() => expect(view.getByText('¥1,500.00')).toBeTruthy());
  queue.get.push({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await waitFor(() => expect(view.getByText('预算服务暂时不可用')).toBeTruthy());
  expect(view.queryByText(/¥0\.00/)).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(view.getByText('未设置')).toBeTruthy());
});

test('响应缺少 progress（旧服务）时显示进度不可用', async () => {
  const { view, queue } = await setup();
  await waitFor(() => expect(view.getByText('未设置')).toBeTruthy());
  queue.get.push({
    status: 200,
    data: { period: 'week', start: WEEK, end: nextDay(WEEK, 7), budget: { amount: '200.00', version: 1 } },
  });
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await waitFor(() => expect(view.getAllByText(/进度不可用/).length).toBeGreaterThan(0));
  expect(view.queryByRole('progressbar')).toBeNull();
  expect(view.queryByText('状态良好')).toBeNull();
});

test('周期快速切换时迟到的旧响应不覆盖当前周期', async () => {
  const { view, queue } = await setup({ month: { amount: '1500.00', version: 1 } });
  await waitFor(() => expect(view.getByText('¥1,500.00')).toBeTruthy());
  let release!: () => void;
  const late = new Promise<void>(resolve => {
    release = resolve;
  });
  queue.get.push(async () => {
    await late;
    return {
      status: 200,
      data: { period: 'week', start: WEEK, end: nextDay(WEEK, 7), budget: { amount: '999.00', version: 9 }, progress: { spent: '0.00', remaining: '999.00', ratioBps: 0, overBudget: false } },
    };
  });
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await fireEvent.press(view.getByRole('button', { name: '预算周期：月' }));
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await waitFor(() => expect(view.getByText('未设置')).toBeTruthy());
  await act(async () => {
    release();
  });
  expect(view.queryByText('¥999.00')).toBeNull();
  expect(view.getByText('未设置')).toBeTruthy();
});

test('设置预算：校验金额，非法输入不发请求', async () => {
  const { view, puts } = await setup();
  await waitFor(() => expect(view.getByRole('button', { name: '设置预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  expect(view.getByText(/当前未设置/)).toBeTruthy();
  for (const [input, error] of [
    ['', '请输入预算金额'],
    ['-5', '预算不能为负数'],
    ['1.234', '金额最多保留两位小数'],
    ['abc', '请输入数字金额，例如 1500 或 1500.50'],
    ['99999999999', '预算不能超过 9,999,999,999.99 元'],
  ]) {
    await fireEvent.changeText(view.getByLabelText('预算金额（元）'), input);
    await fireEvent.press(view.getByRole('button', { name: '保存' }));
    expect(view.getByText(error)).toBeTruthy();
  }
  expect(puts()).toHaveLength(0);
});

test('首次设置用版本 0，保存后关闭弹层、提示并刷新进度；修改时带入当前金额与版本', async () => {
  const { view, puts, budgets } = await setup({ spent: { month: '20.00' } });
  await waitFor(() => expect(view.getByRole('button', { name: '设置预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '200');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('本月预算已设为 ¥200.00')).toBeTruthy());
  expect(view.queryByLabelText('预算金额（元）')).toBeNull();
  expect(JSON.parse(puts()[0][1].body as string)).toEqual({ period: 'month', start: MONTH, amount: '200', expectedVersion: 0 });
  expect(key(puts()[0])).toMatch(/^[a-f0-9]{48}$/);
  await waitFor(() => expect(view.getByText('¥180.00')).toBeTruthy());
  expect(budgets[`month:${MONTH}`]).toEqual({ amount: '200.00', version: 1 });

  await fireEvent.press(view.getByRole('button', { name: '调整预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）').props.value).toBe('200'));
  expect(view.getByText(/当前预算 ¥200\.00/)).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '0');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('本月预算已设为 ¥0.00')).toBeTruthy());
  expect(JSON.parse(puts()[1][1].body as string)).toMatchObject({ amount: '0', expectedVersion: 1 });
  expect(key(puts()[1])).not.toBe(key(puts()[0]));
});

test('结果未知时不报成功，重试原操作沿用同一幂等键', async () => {
  const { view, puts, queue } = await setup();
  await waitFor(() => expect(view.getByRole('button', { name: '设置预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '300');
  queue.put.push({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('服务暂时不可用，保存结果尚未确认，请稍后再点“保存”重试')).toBeTruthy());
  expect(view.getByLabelText('预算金额（元）')).toBeTruthy();
  queue.put.push({ status: 409, code: 'REQUEST_IN_PROGRESS' });
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('上次保存仍在处理中，请稍后再点“保存”确认')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('本月预算已设为 ¥300.00')).toBeTruthy());
  const keys = puts().map(key);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
});

test('版本冲突：重新读取最新预算，提示用户确认，下次保存用新版本和新键', async () => {
  const { view, puts, budgets } = await setup({ month: { amount: '1500.00', version: 1 } });
  await waitFor(() => expect(view.getByRole('button', { name: '调整预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '调整预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  budgets[`month:${MONTH}`] = { amount: '1800.00', version: 2 }; // 其他设备已修改
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '1600');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('预算已在其他设备更新，已重新读取，请确认金额后再保存')).toBeTruthy());
  await waitFor(() => expect(view.getByText(/当前预算 ¥1,800\.00/)).toBeTruthy());
  expect(view.getByLabelText('预算金额（元）').props.value).toBe('1600');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('本月预算已设为 ¥1,600.00')).toBeTruthy());
  expect(JSON.parse(puts()[1][1].body as string)).toMatchObject({ expectedVersion: 2 });
  expect(key(puts()[1])).not.toBe(key(puts()[0]));
});

test('保存中连点只发一次请求，取消不发请求', async () => {
  const { view, puts, queue } = await setup();
  await waitFor(() => expect(view.getByRole('button', { name: '设置预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '50');
  await fireEvent.press(view.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(view.queryByLabelText('预算金额（元）')).toBeNull());
  expect(puts()).toHaveLength(0);
  await fireEvent.press(view.getByRole('button', { name: '设置预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  expect(view.getByLabelText('预算金额（元）').props.value).toBe('');
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '50');
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  queue.put.push(async () => {
    await pending;
    return { status: 409, code: 'REQUEST_IN_PROGRESS' };
  });
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  expect(view.getByRole('button', { name: '保存' }).props.accessibilityState).toMatchObject({ busy: true, disabled: true });
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  expect(puts()).toHaveLength(1);
  await act(async () => {
    release();
  });
  await waitFor(() => expect(view.getByText('上次保存仍在处理中，请稍后再点“保存”确认')).toBeTruthy());
  expect(puts()).toHaveLength(1);
});

test('退出登录后迟到的预算响应不会写回界面', async () => {
  const { view, queue, manager } = await setup();
  await waitFor(() => expect(view.getByText('未设置')).toBeTruthy());
  let release!: () => void;
  const late = new Promise<void>(resolve => {
    release = resolve;
  });
  queue.get.push(async () => {
    await late;
    return {
      status: 200,
      data: { period: 'week', start: WEEK, end: nextDay(WEEK, 7), budget: { amount: '777.00', version: 1 }, progress: { spent: '0.00', remaining: '777.00', ratioBps: 0, overBudget: false } },
    };
  });
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await act(async () => {
    await manager.logout();
  });
  await waitFor(() => expect(view.getByRole('button', { name: '登录' })).toBeTruthy());
  await act(async () => {
    release();
  });
  expect(view.queryByText('¥777.00')).toBeNull();
});

test('版本冲突后重新读取也失败时，弹层与输入保留，不误报成功', async () => {
  const { view, queue, budgets } = await setup({ month: { amount: '1500.00', version: 1 } });
  await waitFor(() => expect(view.getByRole('button', { name: '调整预算' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '调整预算' }));
  await waitFor(() => expect(view.getByLabelText('预算金额（元）')).toBeTruthy());
  budgets[`month:${MONTH}`] = { amount: '1800.00', version: 2 };
  queue.get.push({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '1600');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('预算已在其他设备更新，已重新读取，请确认金额后再保存')).toBeTruthy());
  await waitFor(() => expect(view.getByText('预算服务暂时不可用')).toBeTruthy());
  expect(view.getByLabelText('预算金额（元）').props.value).toBe('1600');
  expect(view.queryByText(/预算已设为/)).toBeNull();
});
