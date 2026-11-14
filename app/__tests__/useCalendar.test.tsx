import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiClient } from '../src/api/client';
import { useSession } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { monthDays } from '../src/screens/calendar/calendar';
import { useCalendar } from '../src/screens/calendar/useCalendar';

jest.mock('../src/auth/context', () => ({ useSession: jest.fn() }));
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return { useFocusEffect: (callback: () => void) => React.useEffect(callback, [callback]) };
});

function response(month: string, direction?: string) {
  return { ok: true, status: 200, json: async () => ({ data: {
    month, filters: { from: null, to: null, direction: direction ?? null }, totals: { income: '0.00', expense: '0.00', balance: '0.00' },
    days: monthDays(month).map(date => ({ date, inRange: true, income: '0.00', expense: '0.00', balance: '0.00' })),
  } }) } as Response;
}
function setup() {
  const http = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const session = new AbortController();
  const client = new ApiClient({ baseUrl: 'https://api.example.com', tokenProvider: () => 'token', fetchImpl: http });
  const manager = { scope: () => ({ client, current: () => !session.signal.aborted, signal: session.signal }) } as unknown as SessionManager;
  jest.mocked(useSession).mockReturnValue({ manager, state: { status: 'authenticated', userId: 'owner', pending: 0 } });
  return { http, session, manager };
}
it('切月立即移除旧结果，并且迟到响应不能覆盖最新条件', async () => {
  const { http } = setup();
  let first!: (value: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { first = resolve; })).mockResolvedValueOnce(response('2027-01'));
  const view = await renderHook((props: { month: string }) => useCalendar({ month: props.month }), { initialProps: { month: '2026-12' } });
  await waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  await view.rerender({ month: '2027-01' });
  await waitFor(() => expect(view.result.current.state).toMatchObject({ status: 'ready', view: { month: '2027-01' } }));
  await act(async () => first(response('2026-12')));
  expect(view.result.current.state).toMatchObject({ status: 'ready', view: { month: '2027-01' } });
});
it('数据库错误不能伪装零月，重试可恢复，方向通过真实适配发送', async () => {
  const { http } = setup();
  http.mockResolvedValueOnce({ ok: false, status: 503, text: async () => JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'safe' } }) } as Response)
    .mockResolvedValueOnce(response('2026-12', 'expense'));
  const view = await renderHook(() => useCalendar({ month: '2026-12', direction: 'expense' }));
  await waitFor(() => expect(view.result.current.state.status).toBe('error'));
  expect(view.result.current.state).not.toHaveProperty('view');
  await act(() => view.result.current.reload());
  await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
  expect(http.mock.calls[1][0]).toBe('https://api.example.com/ledger/calendar?month=2026-12&direction=expense');
  expect(new Headers(http.mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer token');
});
it('换号不显示旧用户数据，撤销后不采纳迟到响应', async () => {
  const { http, session, manager } = setup();
  let late!: (value: Response) => void;
  http.mockResolvedValueOnce(response('2026-12')).mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  const view = await renderHook(() => useCalendar({ month: '2026-12' }));
  await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
  jest.mocked(useSession).mockReturnValue({ manager, state: { status: 'authenticated', userId: 'other', pending: 0 } });
  await view.rerender(undefined);
  expect(view.result.current.state.status).toBe('loading');
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await act(async () => { session.abort(); late(response('2026-12')); });
  expect(view.result.current.state).not.toHaveProperty('view');
});
it.each([403, 404])('读取失败 %i 提供明确说明而非成功零额', async status => {
  const { http } = setup();
  http.mockResolvedValueOnce({ ok: false, status, text: async () => JSON.stringify({ error: { code: 'NOT_FOUND', message: 'safe' } }) } as Response);
  const view = await renderHook(() => useCalendar({ month: '2026-12' }));
  await waitFor(() => expect(view.result.current.state.status).toBe('error'));
  expect(view.result.current.state).not.toHaveProperty('view');
  expect(view.result.current.state).toMatchObject({ message: expect.stringContaining(status === 403 ? '权限' : '尚未提供') });
});
