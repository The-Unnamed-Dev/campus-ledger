import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { listEntries, type LedgerPage, type ListQuery } from './ledgerApi';

type PageState = LedgerPage & { key: string; status: 'loading' | 'ready' | 'error'; moreLoading: boolean; error: string };
const empty = (key: string): PageState => ({ key, status: 'loading', moreLoading: false, error: '',
  items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } });

/** One focused query owns its pages. Changing date, filters or account invalidates all prior responses (#73). */
export function useLedgerPage(query: Omit<ListQuery, 'cursor'>, enabled = true) {
  const { manager, state: session } = useSession();
  const { from, to, direction, categoryId, limit } = query;
  const key = JSON.stringify([session.userId, enabled, from, to, direction, categoryId === undefined ? 'all' : categoryId, limit]);
  const latest = useRef(key); latest.current = key;
  const focused = useRef(false), sequence = useRef(0);
  const request = useRef<{ id: number; controller: AbortController } | null>(null);
  const [page, setPage] = useState<PageState>(() => empty(key));
  const load = useCallback(async (mode: 'reset' | 'more', cursor?: string) => {
    if (!enabled || !focused.current || latest.current !== key || (mode === 'more' && request.current)) { return; }
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    request.current?.controller.abort();
    const id = ++sequence.current, controller = new AbortController();
    request.current = { id, controller };
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    if (scope.signal.aborted) { controller.abort(); }
    const accept = () => focused.current && id === sequence.current && latest.current === key && !controller.signal.aborted && scope.current();
    setPage(current => mode === 'reset' ? empty(key) : { ...current, moreLoading: true });
    try {
      const next = await listEntries(scope.client, { from, to, direction, categoryId, limit, cursor }, controller.signal);
      if (!accept()) { return; }
      setPage(current => ({ ...next, key, status: 'ready', moreLoading: false, error: '',
        items: mode === 'reset' ? next.items : [...current.items, ...next.items] }));
    } catch (error) {
      if (!accept()) { return; }
      const message = error instanceof ApiError && error.status === 401 ? '登录已失效，请重新登录' :
        error instanceof ApiError && error.status === 403 ? '没有读取当前账本的权限，请核对账号' :
        mode === 'more' && error instanceof ApiError && error.status === 400 ? '分页已失效，请重新读取账单' :
        '账单暂时无法读取，请检查网络后重试';
      setPage({ ...empty(key), status: 'error', error: message });
    } finally {
      scope.signal.removeEventListener('abort', abort);
      if (request.current?.id === id) { request.current = null; }
    }
  }, [manager, key, from, to, direction, categoryId, limit, enabled]);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    load('reset').catch(() => undefined);
    return () => { focused.current = false; ++sequence.current; request.current?.controller.abort(); request.current = null; };
  }, [load]));
  // A write can finish after the user changes filters. Refresh the current query, not its old closure.
  const currentLoad = useRef(load); currentLoad.current = load;
  const reload = useCallback(() => currentLoad.current('reset'), []);
  const visible = page.key === key && session.status === 'authenticated' ? page : empty(key);
  return { ...visible, loading: visible.status === 'loading', load, reload };
}
