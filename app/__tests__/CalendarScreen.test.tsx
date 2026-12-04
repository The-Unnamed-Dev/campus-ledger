import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { RootNavigator, RootStackParamList } from '../src/navigation/RootNavigator';
import { businessToday } from '../src/budgets/budget';
import { dateTitle, monthDays, shiftMonth } from '../src/screens/calendar/calendar';
import { dateTitle as pickerDateTitle } from '../src/screens/ledger/ledgerFormat';

function response(status: number, data: unknown) {
  return { ok: status < 300, status, json: async () => ({ data }), text: async () => JSON.stringify({ error: { code: 'AUTHENTICATION_FAILED', message: 'safe' } }) } as Response;
}
async function setup() {
  let vault = { active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() }, revocations: [], changes: [] };
  const http = jest.fn(async (url: string) => {
    if (url.endsWith('/auth/me')) { return response(200, { userId: 'person' }); }
    if (url.endsWith('/account/profile')) { return response(200, { userId: 'person', account: 'student', nickname: '测试', school: null, grade: null, version: 1, avatarUrl: null }); }
    if (url.includes('/categories')) { return response(200, []); }
    if (url.includes('/ledger/entries')) { return response(200, { items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } }); }
    if (url.includes('/ledger/calendar')) {
      const query = new URL(url).searchParams, month = query.get('month')!;
      const from = query.get('from'), to = query.get('to'), direction = query.get('direction');
      return response(200, { month, filters: { from, to, direction }, totals: { income: '0.00', expense: '0.00', balance: '0.00' },
        days: monthDays(month).map(date => {
          const inRange = (!from || date >= from) && (!to || date < to);
          return { date, inRange, income: inRange ? '0.00' : null, expense: inRange ? '0.00' : null, balance: inRange ? '0.00' : null };
        }) });
    }
    return response(200, {});
  });
  const manager = new SessionManager('https://api.example.com', {
    read: async () => vault, write: async next => { vault = next as typeof vault; },
  }, http as unknown as typeof fetch);
  const navigator = createNavigationContainerRef<RootStackParamList>();
  const view = await render(<SafeAreaProvider><SessionProvider manager={manager}><NavigationContainer ref={navigator}><RootNavigator /></NavigationContainer></SessionProvider></SafeAreaProvider>);
  const openCalendar = async () => {
    await fireEvent.press(await view.findByRole('button', { name: /^筛选，/ }));
    await fireEvent.press(await view.findByRole('button', { name: '查看日历' }));
    await view.findByRole('header', { name: /收支概览/ });
  };
  await fireEvent.press(await view.findByRole('button', { name: '账单' }));
  await openCalendar();
  return { view, http, navigator, openCalendar };
}
it('从真实导航入口打开月历，选择零日查看全部收支，返回保留筛选，改条件清除选择', async () => {
  const { view, http } = await setup();
  const month = businessToday().slice(0, 7);
  await fireEvent.press(view.getByRole('button', { name: /收支类型：支出/ }));
  await waitFor(() => expect(http.mock.calls.some(([url]) => url.endsWith(`month=${month}&direction=expense`))).toBe(true));
  const first = view.getByRole('button', { name: new RegExp(`${Number(month.slice(0, 4))}年${Number(month.slice(5))}月1日`) });
  await fireEvent.press(first);
  await waitFor(() => expect(view.getByRole('header', { name: /当日明细/ })).toBeTruthy());
  expect(http.mock.calls.some(([url]) => url.endsWith(`/ledger/entries?from=${month}-01&to=${month}-02&limit=20`))).toBe(true);
  await view.findByText(`仅查看 ${month}-01 · 全部收支 · 全部分类`);
  await fireEvent.press(view.getByRole('button', { name: '返回月历' }));
  await waitFor(() => expect(view.getByRole('header', { name: /收支概览/ })).toBeTruthy());
  expect(view.getByRole('button', { name: '收支类型：支出' }).props.accessibilityState.selected).toBe(true);
  expect(view.getByText('所选日期 · 当前筛选收支')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '下个月' }));
  expect(view.queryByText('所选日期 · 当前筛选收支')).toBeNull();
  await waitFor(() => expect(view.getByRole('header', { name: /收支概览/ })).toBeTruthy());
}, 20000);
it('真实会话钩子处理 401，清除月历并返回登录页', async () => {
  const { view, http } = await setup();
  http.mockResolvedValueOnce(response(401, {}));
  await fireEvent.press(view.getByRole('button', { name: '下个月' }));
  await waitFor(() => expect(view.getByRole('button', { name: '登录' })).toBeTruthy());
  expect(view.queryByRole('header', { name: /收支概览/ })).toBeNull();
}, 20000);
it('原生日期筛选允许同日起止，并将包含的结束日转换为 API 不包含上界', async () => {
  const { view, http } = await setup();
  const month = businessToday().slice(0, 7), prefix = `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;
  await fireEvent.press(view.getByRole('button', { name: '时间段：自定义' }));
  await fireEvent.press(view.getByRole('button', { name: '起始日期：选择日期' }));
  await fireEvent.press(view.getByRole('button', { name: new RegExp(`^${prefix}5日`) }));
  await fireEvent.press(view.getByRole('button', { name: '结束日期：选择日期' }));
  const earlier = view.getByRole('button', { name: new RegExp(`^${prefix}4日`) });
  expect(earlier.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(view.getByRole('button', { name: new RegExp(`^${prefix}5日`) }));
  await waitFor(() => expect(http.mock.calls.some(([url]) => url.includes(`from=${month}-05&to=${month}-06`))).toBe(true));
  await waitFor(() => expect(view.getByRole('button', { name: new RegExp(`${prefix}6日.*筛选范围外`) })).toBeTruthy());
}, 20000);
it('日历底栏保留既有账单和记账入口，返回日历时可重新读取', async () => {
  const { view, http, navigator, openCalendar } = await setup();
  const before = http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length;
  const ledgerRoute = () => navigator.getRootState()?.routes.find(route => route.name === 'Main')
    ?.state?.routes.find(route => route.name === 'Ledger')?.key;
  const ledgerKey = ledgerRoute();
  expect(ledgerKey).toBeDefined();
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByRole('button', { name: '保存' })).toBeTruthy());
  expect(ledgerRoute()).toBe(ledgerKey);
  await fireEvent.press(view.getByRole('button', { name: '取消' }));
  expect(navigator.getCurrentRoute()?.name).toBe('Calendar');
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  expect(ledgerRoute()).toBe(ledgerKey);
  await view.findByRole('button', { name: '账单视图：明细' });
  await openCalendar();
  await waitFor(() => expect(http.mock.calls.filter(([url]) => url.includes('/ledger/calendar')).length).toBeGreaterThan(before));
}, 20000);
it('跨月筛选随浏览月份取交集，空日与范围外日期保持区别', async () => {
  const { view, http } = await setup();
  const month = businessToday().slice(0, 7), next = shiftMonth(month, 1)!;
  await fireEvent.press(view.getByRole('button', { name: '时间段：自定义' }));
  await fireEvent.press(view.getByRole('button', { name: '起始日期：选择日期' }));
  await fireEvent.press(view.getByRole('button', { name: pickerDateTitle(`${month}-05`) }));
  await fireEvent.press(view.getByRole('button', { name: '结束日期：选择日期' }));
  await fireEvent.press(view.getByRole('button', { name: '下个月' }));
  await fireEvent.press(view.getByRole('button', { name: pickerDateTitle(`${next}-05`) }));
  await waitFor(() => expect(view.getByRole('header', { name: /收支概览/ })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '下个月' }));
  await waitFor(() => expect(http.mock.calls.some(([url]) => url.endsWith(`month=${next}&from=${month}-05&to=${next}-06`))).toBe(true));
  await waitFor(() => expect(view.getByRole('button', { name: new RegExp(`^${dateTitle(`${next}-05`)}.*收入0.00元`) })).toBeTruthy());
  const outside = view.getByRole('button', { name: new RegExp(`^${dateTitle(`${next}-06`)}.*筛选范围外`) });
  await fireEvent.press(outside);
  await waitFor(() => expect(view.getByRole('header', { name: /当日明细/ })).toBeTruthy());
  expect(http.mock.calls.some(([url]) => url.endsWith(`/ledger/entries?from=${next}-06&to=${next}-07&limit=20`))).toBe(true);
  await fireEvent.press(view.getByRole('button', { name: '返回月历' }));
  await waitFor(() => expect(view.getByRole('header', { name: /收支概览/ })).toBeTruthy());
  expect(view.getByText('所选日期在筛选范围外，不计入当前概览')).toBeTruthy();
}, 20000);
