import { useCallback, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { getCalendar } from '../ledger/ledgerApi';
import { asCalendarView, CalendarQuery, CalendarView, queryPath } from './calendar';

type State = { key: string; status: 'ready'; view: CalendarView } | { key: string; status: 'loading' | 'error'; message?: string };
export function useCalendar(query: CalendarQuery) {
  const { manager, state: session } = useSession();
  const { month, from, to, direction } = query;
  const path = queryPath(query), key = `${session.status === 'authenticated' ? session.userId : 'guest'}:${path}`;
  const [state, setState] = useState<State>({ key, status: 'loading' });
  const [revision, setRevision] = useState(0);
  useFocusEffect(useCallback(() => {
    let active = true;
    const controller = new AbortController();
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    const accept = () => active && !controller.signal.aborted && scope.current();
    setState({ key, status: 'loading', message: revision ? '正在重新读取月历' : undefined });
    getCalendar(scope.client, { month, from, to, direction }, controller.signal).then(data => {
      if (accept()) { setState({ key, status: 'ready', view: asCalendarView(data, { month, from, to, direction }) }); }
    }).catch(error => {
      if (!accept()) { return; }
      const message = error instanceof ApiError && error.status === 401 ? '登录已失效，请重新登录' :
        error instanceof ApiError && error.status === 403 ? '没有读取当前账本月历的权限，请返回账单核对账号' :
        error instanceof ApiError && error.status === 404 ? '当前服务尚未提供月历功能' : '月历暂时无法读取，请检查网络后重试';
      setState({ key, status: 'error', message });
    });
    return () => { active = false; controller.abort(); scope.signal.removeEventListener('abort', abort); };
  }, [key, manager, revision, month, from, to, direction]));
  return { state: state.key === key && session.status === 'authenticated' ? state : { key, status: 'loading' as const }, reload: () => setRevision(n => n + 1) };
}
