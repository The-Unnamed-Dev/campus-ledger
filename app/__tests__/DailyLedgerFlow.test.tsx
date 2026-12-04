import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { RootNavigator, type RootStackParamList } from '../src/navigation/RootNavigator';
import { businessToday } from '../src/budgets/budget';
import { dateTitle, monthDays, shiftMonth } from '../src/screens/calendar/calendar';
import { dateTitle as editDateTitle } from '../src/screens/ledger/ledgerFormat';
import type { LedgerEntry } from '../src/screens/ledger/ledgerApi';

// Mirror the native execution environment for the existing secure request-id generator.
beforeAll(() => { (globalThis as typeof globalThis & { RN$Bridgeless?: boolean }).RN$Bridgeless = true; });
afterAll(() => { delete (globalThis as typeof globalThis & { RN$Bridgeless?: boolean }).RN$Bridgeless; });

const month = businessToday().slice(0, 7), next = shiftMonth(month, 1)!;
const firstEntryLabel = 'day-row-1，支出 ¥1.00，未分类';
const makeEntry = (n: number, day = '05'): LedgerEntry => ({ id: n.toString(16).padStart(32, '0'), amount: n === 45 ? '100.00' : '1.00',
  direction: n === 45 ? 'income' : 'expense', categoryId: null, merchant: `day-row-${n}`, note: null, occurredOn: `${month}-${day}`,
  scene: null, source: 'manual', version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
const totals = (items: LedgerEntry[]) => {
  const income = items.filter(item => item.direction === 'income').reduce((n, item) => n + Number(item.amount), 0);
  const expense = items.filter(item => item.direction === 'expense').reduce((n, item) => n + Number(item.amount), 0);
  return { income: income.toFixed(2), expense: expense.toFixed(2), balance: (income - expense).toFixed(2) };
};
const response = (status: number, data: unknown) => ({ ok: status < 300, status, json: async () => ({ data }),
  text: async () => JSON.stringify({ error: { code: status === 404 ? 'NOT_FOUND' : 'SERVICE_UNAVAILABLE', message: 'test' } }) } as Response);

async function setup(count = 45, day = '05') {
  let entries = Array.from({ length: count }, (_, i) => makeEntry(i + 1, day));
  let failSave = false;
  let saveGate: Promise<void> | undefined;
  let vault = { active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() }, revocations: [], changes: [] };
  const http = jest.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    const parsed = new URL(url), params = parsed.searchParams;
    if (parsed.pathname === '/auth/me') return response(200, { userId: 'owner' });
    if (parsed.pathname === '/account/profile') return response(200, { userId: 'owner', account: 'student', nickname: '测试', school: null, grade: null, version: 1, avatarUrl: null });
    if (parsed.pathname === '/categories') return response(200, []);
    const id = /^\/ledger\/entries\/([^/]+)$/.exec(parsed.pathname)?.[1];
    if (id) {
      const item = entries.find(entry => entry.id === id);
      if (!item) return response(404, {});
      if (options?.method === 'PATCH') {
        const gate = saveGate; saveGate = undefined;
        if (gate) await gate;
        if (failSave) { failSave = false; return response(503, {}); }
        Object.assign(item, JSON.parse(String(options.body))); ++item.version;
      }
      if (options?.method === 'DELETE') { entries = entries.filter(entry => entry.id !== id); return response(200, { id }); }
      return response(200, { ...item });
    }
    const filtered = entries.filter(item => (!params.get('from') || item.occurredOn >= params.get('from')!) &&
      (!params.get('to') || item.occurredOn < params.get('to')!) && (!params.get('direction') || item.direction === params.get('direction')));
    if (parsed.pathname === '/ledger/entries') {
      const offset = Number(params.get('cursor') ?? '0'), limit = Number(params.get('limit') ?? '20');
      return response(200, { items: filtered.slice(offset, offset + limit).map(item => ({ ...item })), totalCount: filtered.length,
        totals: totals(filtered), nextCursor: offset + limit < filtered.length ? String(offset + limit) : null });
    }
    if (parsed.pathname === '/ledger/calendar') {
      const value = params.get('month')!;
      const monthly = filtered.filter(item => item.occurredOn.startsWith(value));
      return response(200, { month: value, filters: { from: params.get('from'), to: params.get('to'), direction: params.get('direction') },
        totals: totals(monthly), days: monthDays(value).map(date => {
          const inRange = (!params.get('from') || date >= params.get('from')!) && (!params.get('to') || date < params.get('to')!);
          return { date, inRange, ...(inRange ? totals(monthly.filter(item => item.occurredOn === date)) : { income: null, expense: null, balance: null }) };
        }) });
    }
    return response(200, {});
  });
  const manager = new SessionManager('https://api.example.com', { read: async () => vault, write: async value => { vault = value as typeof vault; } }, http as unknown as typeof fetch);
  const navigator = createNavigationContainerRef<RootStackParamList>();
  const view = await render(<SafeAreaProvider><SessionProvider manager={manager}><NavigationContainer ref={navigator}><RootNavigator /></NavigationContainer></SessionProvider></SafeAreaProvider>);
  await waitFor(() => expect(view.getByRole('button', { name: '账单' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await fireEvent.press(await view.findByRole('button', { name: /^筛选，/ }));
  await fireEvent.press(await view.findByRole('button', { name: '查看日历' }));
  await waitFor(() => expect(view.getByRole('header', { name: /收支概览/ })).toBeTruthy());
  const choose = async () => {
    await fireEvent.press(view.getByRole('button', { name: new RegExp(`^${dateTitle(`${month}-${day}`)}`) }));
    await waitFor(() => expect(view.getByRole('header', { name: /当日明细/ })).toBeTruthy());
    await view.findByText(`共 ${count} 笔`);
  };
  return { view, http, navigator, choose, remove: () => { entries = []; }, failNextSave: () => { failSave = true; },
    holdNextSave: () => { let release!: () => void; saveGate = new Promise(resolve => { release = resolve; }); return release; } };
}

it('月历筛选不污染当日全部明细，多页可达，跨月编辑后返回保留筛选并刷新', async () => {
  const { view, http, navigator, choose } = await setup();
  await fireEvent.press(view.getByRole('button', { name: '收支类型：支出' }));
  await choose();
  expect(view.getByText('共 45 笔')).toBeTruthy();
  expect(view.getByText('已加载 20 / 45 笔 · 合计包含当天全部筛选结果')).toBeTruthy();
  expect(view.getByText('收入 ¥100.00')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(view.getByText('已加载 40 / 45 笔 · 合计包含当天全部筛选结果')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(view.getByText('day-row-45')).toBeTruthy());
  expect(view.queryByRole('button', { name: '加载更多' })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: firstEntryLabel }));
  await waitFor(() => expect(view.getByRole('header', { name: '账目详情' })).toBeTruthy());
  expect(http.mock.calls.some(([url]) => url.endsWith(`/ledger/entries/${makeEntry(1).id}`))).toBe(true);
  await fireEvent.changeText(view.getByLabelText('金额（元）'), '12.34');
  await fireEvent.press(view.getByRole('button', { name: `日期 ${editDateTitle(`${month}-05`, null)}` }));
  await fireEvent.press(view.getByRole('button', { name: '下个月' }));
  await fireEvent.press(view.getByRole('button', { name: editDateTitle(`${next}-01`) }));
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('共 44 笔')).toBeTruthy());
  expect(view.queryByText('day-row-1')).toBeNull();
  expect(view.queryByRole('button', { name: '加载更多' })).not.toBeNull();
  const before = http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length;
  await fireEvent.press(view.getByRole('button', { name: '返回月历' }));
  await waitFor(() => expect(http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length).toBeGreaterThan(before));
  expect(view.getByRole('button', { name: '收支类型：支出' }).props.accessibilityState.selected).toBe(true);
  expect(view.getByRole('button', { name: new RegExp(`^${dateTitle(`${month}-05`)}`) }).props.accessibilityState.selected).toBe(true);
  const routes = navigator.getRootState()?.routes;
  expect(routes?.map(route => route.name)).toEqual(['Main', 'Calendar']);
  expect(routes?.[0].state?.routes[routes[0].state?.index ?? 0]?.name).toBe('Ledger');
}, 30000);

it('删除当天最后一笔后变为空态，恢复全部仍锁定当天，返回月历重新读取', async () => {
  const { view, http, choose } = await setup(1, '06'); await choose();
  await fireEvent.press(view.getByRole('button', { name: firstEntryLabel }));
  await waitFor(() => expect(view.getByRole('header', { name: '账目详情' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '删除账目' }));
  await fireEvent.press(view.getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(view.getByText('当天暂无符合条件的账单')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '筛选' }));
  await fireEvent.press(await view.findByRole('button', { name: '收支类型：收入' }));
  await fireEvent.press(view.getByRole('button', { name: '应用筛选' }));
  await waitFor(() => expect(view.getByText('当天暂无符合条件的账单')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '恢复当天全部收支' }));
  await view.findByText(`仅查看 ${month}-06 · 全部收支 · 全部分类`);
  expect(http.mock.calls.filter(([url]) => url.includes('/ledger/entries?')).slice(-1)[0][0]).toContain(`from=${month}-06&to=${month}-07`);
  const before = http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length;
  await fireEvent.press(view.getByRole('button', { name: '返回月历' }));
  await waitFor(() => expect(http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length).toBeGreaterThan(before));
}, 30000);

it('单笔详情已删除时刷新当日列表，不能把列表内容当作当前详情', async () => {
  const { view, choose, remove } = await setup(1); await choose(); remove();
  await fireEvent.press(view.getByRole('button', { name: firstEntryLabel }));
  await waitFor(() => expect(view.getByText('当天暂无符合条件的账单')).toBeTruthy());
  expect(view.queryByRole('header', { name: '账目详情' })).toBeNull();
}, 30000);

it('保存失败保留表单，重试仍用原幂等键，不被返回刷新自动重放', async () => {
  const { view, http, choose, failNextSave } = await setup(1); await choose();
  await fireEvent.press(view.getByRole('button', { name: firstEntryLabel }));
  await waitFor(() => expect(view.getByRole('header', { name: '账目详情' })).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('金额（元）'), '12.34'); failNextSave();
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.getByText('服务暂时不可用，请稍后重试')).toBeTruthy());
  expect(view.getByLabelText('金额（元）').props.value).toBe('12.34');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(view.queryByRole('header', { name: '账目详情' })).toBeNull());
  const writes = http.mock.calls.filter(([, options]) => options?.method === 'PATCH');
  expect(writes).toHaveLength(2);
  expect(new Headers(writes[0][1]?.headers).get('Idempotency-Key')).toBe(new Headers(writes[1][1]?.headers).get('Idempotency-Key'));
  await act(() => undefined);
}, 30000);

it('保存返回前关闭详情并切换筛选，写入完成后刷新当前条件而非卡在旧查询', async () => {
  const { view, http, choose, holdNextSave } = await setup(1); await choose();
  await fireEvent.press(view.getByRole('button', { name: firstEntryLabel }));
  await waitFor(() => expect(view.getByRole('header', { name: '账目详情' })).toBeTruthy());
  await fireEvent.changeText(view.getByLabelText('金额（元）'), '12.34');
  const release = holdNextSave(); await fireEvent.press(view.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(http.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(true));
  await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
  await fireEvent.press(await view.findByRole('button', { name: '筛选' }));
  await fireEvent.press(await view.findByRole('button', { name: '收支类型：收入' }));
  await fireEvent.press(view.getByRole('button', { name: '应用筛选' }));
  await waitFor(() => expect(view.getByText('当天暂无符合条件的账单')).toBeTruthy());
  const reads = () => http.mock.calls.filter(([url]) => url.includes('/ledger/entries?'));
  const before = reads().length; await act(async () => release());
  await waitFor(() => expect(reads().length).toBeGreaterThan(before));
  await waitFor(() => expect(view.getByText('当天暂无符合条件的账单')).toBeTruthy());
  expect(reads().slice(-1)[0][0]).toContain('direction=income');
  expect(view.queryByText('正在读取账单…')).toBeNull();
  expect(http.mock.calls.filter(([, options]) => options?.method === 'PATCH')).toHaveLength(1);
}, 30000);
