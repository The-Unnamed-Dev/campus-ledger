import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiClient } from '../src/api/client';
import { useSession } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { dailyBounds } from '../src/screens/ledger/dailyLedger';
import { useLedgerPage } from '../src/screens/ledger/useLedgerPage';
import { notifyLedgerChanged, useLedgerChanges } from '../src/screens/ledger/ledgerChanges';
import type { LedgerEntry, LedgerPage } from '../src/screens/ledger/ledgerApi';

jest.mock('../src/auth/context', () => ({ useSession: jest.fn() }));
let mockFocused = true;
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return { useFocusEffect: (callback: () => void) => {
    const focused = mockFocused;
    React.useEffect(() => {
      if (focused) return callback();
    }, [callback, focused]);
  } };
});
afterEach(() => { mockFocused = true; });
const entry = (id: string, date = '2024-02-29'): LedgerEntry => ({ id, amount: '1.00', direction: 'expense', categoryId: null,
  merchant: id, note: null, occurredOn: date, version: 1, source: 'manual', scene: null, createdAt: '', updatedAt: '' });
function response(items = [entry('first')], nextCursor: string | null = null): Response {
  const data: LedgerPage = { items, nextCursor, totalCount: 45, totals: { income: '8.00', expense: '37.00', balance: '-29.00' } };
  return { ok: true, status: 200, json: async () => ({ data }) } as Response;
}
function setup() {
  const http = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const session = new AbortController();
  const client = new ApiClient({ baseUrl: 'https://api.example.com', tokenProvider: () => 'test-token', fetchImpl: http });
  const manager = { scope: () => ({ client, current: () => !session.signal.aborted, signal: session.signal }) } as unknown as SessionManager;
  const state = { status: 'authenticated' as const, userId: 'owner', pending: 0 };
  jest.mocked(useSession).mockReturnValue({ manager, state });
  return { http, session, manager, state };
}
const query = (date = '2024-02-29') => ({ ...dailyBounds(date)!, limit: 20 });

it('跟随游标到末页，合计与笔数取全量响应而非已加载页', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce(response([entry('first')], 'cursor_1'))
    .mockResolvedValueOnce(response([entry('second')], 'cursor_2'))
    .mockResolvedValueOnce(response([entry('third')], null));
  const view = await renderHook(() => useLedgerPage(query()));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  expect(view.result.current.totalCount).toBe(45);
  expect(view.result.current.totals.expense).toBe('37.00');
  await act(() => view.result.current.load('more', view.result.current.nextCursor!));
  await act(() => view.result.current.load('more', view.result.current.nextCursor!));
  expect(view.result.current.items.map(item => item.id)).toEqual(['first', 'second', 'third']);
  expect(view.result.current.nextCursor).toBeNull();
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    'https://api.example.com/ledger/entries?from=2024-02-29&to=2024-03-01&limit=20',
    'https://api.example.com/ledger/entries?from=2024-02-29&to=2024-03-01&limit=20&cursor=cursor_1',
    'https://api.example.com/ledger/entries?from=2024-02-29&to=2024-03-01&limit=20&cursor=cursor_2',
  ]);
});
it('同一页快速重复加载只发一次请求', async () => {
  const { http } = setup(); let finish!: (response: Response) => void;
  http.mockResolvedValueOnce(response([entry('first')], 'c')).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = await renderHook(() => useLedgerPage(query()));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  let pending!: Promise<void>;
  await act(() => { pending = view.result.current.load('more', 'c'); view.result.current.load('more', 'c'); });
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await act(async () => { finish(response([entry('second')])); await pending; });
  expect(view.result.current.items).toHaveLength(2);
});
it('换日丢弃旧分页及迟到错误，新条件请求不携带旧游标', async () => {
  const { http } = setup(); let late!: (response: Response) => void;
  http.mockResolvedValueOnce(response([entry('first')], 'old_cursor'))
    .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce(response([entry('new-day', '2024-03-01')]));
  const view = await renderHook(({ date }: { date: string }) => useLedgerPage(query(date)), { initialProps: { date: '2024-02-29' } });
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  await act(() => { view.result.current.load('more', 'old_cursor'); });
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await view.rerender({ date: '2024-03-01' });
  await waitFor(() => expect(view.result.current.items[0]?.id).toBe('new-day'));
  await act(() => late({ ok: false, status: 503, text: async () => JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE' } }) } as Response));
  expect(view.result.current.status).toBe('ready');
  expect(view.result.current.items[0].id).toBe('new-day');
  expect(String(http.mock.calls[2][0])).not.toContain('cursor');
});
it('改变方向立即清掉旧结果，旧成功不能覆盖新结果', async () => {
  const { http } = setup(); let late!: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { late = resolve; })).mockResolvedValueOnce(response([entry('income')]));
  const view = await renderHook(({ direction }: { direction: 'income' | 'expense' }) => useLedgerPage({ ...query(), direction }), { initialProps: { direction: 'expense' } });
  await waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  await view.rerender({ direction: 'income' });
  await waitFor(() => expect(view.result.current.items[0]?.id).toBe('income'));
  await act(() => late(response([entry('old')])));
  expect(view.result.current.items[0].id).toBe('income');
  expect(String(http.mock.calls[1][0])).toContain('direction=income');
});
it('分页游标失效后重读第一页，失败不冒充成功空集', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce(response([entry('first')], 'bad'))
    .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ error: { code: 'INVALID_REQUEST' } }) } as Response)
    .mockResolvedValueOnce(response([entry('fresh')]));
  const view = await renderHook(() => useLedgerPage(query()));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  await act(() => view.result.current.load('more', 'bad'));
  expect(view.result.current).toMatchObject({ status: 'error', items: [], nextCursor: null, error: expect.stringContaining('分页已失效') });
  await act(() => view.result.current.load('reset'));
  expect(view.result.current.items[0].id).toBe('fresh');
  expect(String(http.mock.calls[2][0])).not.toContain('cursor');
});
it.each([401, 403, 503])('当日读取失败 %i 返回可恢复错误', async status => {
  const { http } = setup();
  http.mockResolvedValueOnce({ ok: false, status, text: async () => JSON.stringify({ error: { code: 'HTTP_ERROR' } }) } as Response);
  const view = await renderHook(() => useLedgerPage(query()));
  await waitFor(() => expect(view.result.current.status).toBe('error'));
  expect(view.result.current.error).toContain(status === 401 ? '登录已失效' : status === 403 ? '权限' : '重试');
});
it('最高日发送 from 且不发送 to', async () => {
  const { http } = setup(); http.mockResolvedValue(response([]));
  const view = await renderHook(() => useLedgerPage(query('9999-12-31')));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  expect(String(http.mock.calls[0][0])).toBe('https://api.example.com/ledger/entries?from=9999-12-31&limit=20');
});
it('写入完成时刷新当前筛选；旧查询的回调不能中断或清空新列表', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce(response([entry('old-day')]))
    .mockResolvedValueOnce(response([entry('new-day', '2024-03-01')]))
    .mockResolvedValueOnce(response([entry('fresh-new-day', '2024-03-01')]));
  const view = await renderHook(({ date }: { date: string }) => useLedgerPage(query(date)), { initialProps: { date: '2024-02-29' } });
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  const staleLoad = view.result.current.load, writeCompletionRefresh = view.result.current.reload;
  await view.rerender({ date: '2024-03-01' });
  await waitFor(() => expect(view.result.current.items[0]?.id).toBe('new-day'));
  await act(() => staleLoad('reset'));
  expect(http).toHaveBeenCalledTimes(2);
  expect(view.result.current.items[0].id).toBe('new-day');
  await act(() => writeCompletionRefresh());
  expect(String(http.mock.calls[2][0])).toContain('from=2024-03-01&to=2024-03-02');
  expect(view.result.current.items[0].id).toBe('fresh-new-day');
});
it('换号清除旧页，会话撤销后不采纳在途响应', async () => {
  const { http, manager, session } = setup(); let late!: (response: Response) => void;
  http.mockResolvedValueOnce(response([entry('owner-secret')])).mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  const view = await renderHook(() => useLedgerPage(query()));
  await waitFor(() => expect(view.result.current.items[0]?.id).toBe('owner-secret'));
  jest.mocked(useSession).mockReturnValue({ manager, state: { status: 'authenticated', userId: 'other', pending: 0 } });
  await view.rerender(undefined);
  expect(view.result.current.items).toEqual([]);
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await act(() => { session.abort(); late(response([entry('stale-secret')])); });
  expect(view.result.current.items).toEqual([]);
});

it('预加载进行中打开账单复用同一请求，来回切页保留分页和合计', async () => {
  const { http } = setup();
  let complete!: (value: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce(response([entry('second')]));
  mockFocused = false;
  const view = await renderHook(() => useLedgerPage(query(), true, true));
  await waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  mockFocused = true;
  await view.rerender(undefined);
  expect(http).toHaveBeenCalledTimes(1);
  await act(() => complete(response([entry('first')], 'next')));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  await act(() => view.result.current.load('more', 'next'));
  mockFocused = false;
  await view.rerender(undefined);
  mockFocused = true;
  await view.rerender(undefined);
  expect(view.result.current.items.map(item => item.id)).toEqual(['first', 'second']);
  expect(view.result.current.totals.expense).toBe('37.00');
  expect(http).toHaveBeenCalledTimes(2);
});

it('账单预加载失败后首次打开会重试', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' } as Response)
    .mockResolvedValueOnce(response([entry('available')]));
  mockFocused = false;
  const view = await renderHook(() => useLedgerPage(query(), true, true));
  await waitFor(() => expect(view.result.current.status).toBe('error'));
  expect(http).toHaveBeenCalledTimes(1);

  mockFocused = true;
  await view.rerender(undefined);
  await waitFor(() => expect(view.result.current.items.map(item => item.id)).toEqual(['available']));
  expect(http).toHaveBeenCalledTimes(2);
});

it('刷新多页时，同一笔账目跨页移动只显示一次并保留已读行数', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce(response([entry('first'), entry('second')], 'old-next'))
    .mockResolvedValueOnce(response([entry('third')]))
    .mockResolvedValueOnce(response([entry('first'), entry('second')], 'new-next'))
    .mockResolvedValueOnce(response([entry('second')], 'after-moved'))
    .mockResolvedValueOnce(response([entry('third')], 'more'));
  const view = await renderHook(() => useLedgerPage(query(), true, true));
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  await act(() => view.result.current.load('more', 'old-next'));
  await act(() => view.result.current.reload());

  expect(view.result.current.items.map(item => item.id)).toEqual(['first', 'second', 'third']);
  expect(view.result.current.nextCursor).toBe('more');
  expect(http).toHaveBeenCalledTimes(5);
});

it('写入使本会话账单过期，回切先显示同筛选的旧数据，刷新失败可重试', async () => {
  const { http, session } = setup();
  let fail!: (value: Response) => void;
  http.mockResolvedValueOnce(response([entry('before-write')]))
    .mockImplementationOnce(() => new Promise(resolve => { fail = resolve; }))
    .mockResolvedValueOnce(response([entry('after-write')]));
  const view = await renderHook(() => {
    const { revision } = useLedgerChanges();
    return useLedgerPage(query(), true, true, revision);
  });
  await waitFor(() => expect(view.result.current.status).toBe('ready'));
  mockFocused = false;
  await view.rerender(undefined);
  await act(() => notifyLedgerChanged(new AbortController().signal));
  await act(() => notifyLedgerChanged(session.signal));
  expect(http).toHaveBeenCalledTimes(1);

  mockFocused = true;
  await view.rerender(undefined);
  expect(view.result.current.items[0]?.id).toBe('before-write');
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await act(() => fail({ ok: false, status: 503, text: async () => '' } as Response));
  await waitFor(() => expect(view.result.current.error).toContain('上次读取'));
  expect(view.result.current.status).toBe('ready');
  await act(() => view.result.current.load('reset'));
  expect(view.result.current.items[0]?.id).toBe('after-write');
});
