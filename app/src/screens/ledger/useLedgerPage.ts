import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { afterTabPaint } from '../../navigation/afterTabPaint';
import { ledgerRefreshAfterMs } from './ledgerChanges';
import { listEntries, type LedgerPage, type ListQuery } from './ledgerApi';

type PageState = LedgerPage & { key: string; status: 'loading' | 'ready' | 'error'; moreLoading: boolean; error: string };
const empty = (key: string): PageState => ({ key, status: 'loading', moreLoading: false, error: '',
  items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } });

/** One query owns its pages. The main tab can prepare the query before it receives focus. */
export function useLedgerPage(query: Omit<ListQuery, 'cursor'>, enabled = true, retained = false, revision = 0) {
  const { manager, state: session } = useSession();
  const { from, to, direction, categoryId, limit } = query;
  const key = JSON.stringify([session.userId, enabled, from, to, direction, categoryId === undefined ? 'all' : categoryId, limit]);
  const latest = useRef(key); latest.current = key;
  const latestRevision = useRef(revision); latestRevision.current = revision;
  const focused = useRef(false);
  const attempted = useRef<{ key: string; revision: number; at: number } | null>(null);
  const request = useRef<{ controller: AbortController; mode: 'reset' | 'more'; revision: number } | null>(null);
  const [page, setPage] = useState<PageState>(() => empty(key));
  const currentPage = useRef(page); currentPage.current = page;
  const load = useCallback(async (mode: 'reset' | 'more', cursor?: string) => {
    if (!enabled || (!retained && !focused.current) || latest.current !== key) return;
    const version = latestRevision.current;
    if (request.current && (mode === 'more' ||
      (request.current.mode === 'reset' && request.current.revision === version))) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    request.current?.controller.abort();
    const controller = new AbortController();
    request.current = { controller, mode, revision: version };
    if (mode === 'reset') attempted.current = { key, revision: version, at: Date.now() };
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    if (scope.signal.aborted) { controller.abort(); }
    const accept = () => request.current?.controller === controller && latest.current === key &&
      latestRevision.current === version && !controller.signal.aborted && scope.current();
    const previous = currentPage.current;
    const loadedCount = retained && mode === 'reset' && previous.key === key ? previous.items.length : 0;
    setPage(current => {
      if (mode === 'more') return { ...current, moreLoading: true };
      if (retained && current.key === key && current.status === 'ready') {
        return current.moreLoading || current.error ? { ...current, moreLoading: false, error: '' } : current;
      }
      return empty(key);
    });
    try {
      const read = async (pageCursor?: string) => {
        const next = await listEntries(scope.client, { from, to, direction, categoryId, limit, cursor: pageCursor }, controller.signal);
        if (!Array.isArray(next?.items) || !next.totals || !Number.isSafeInteger(next.totalCount) ||
          (next.nextCursor !== null && (typeof next.nextCursor !== 'string' || next.nextCursor === pageCursor))) {
          throw new Error('账单响应格式错误');
        }
        return next;
      };
      const first = await read(cursor);
      const items = new Map(first.items.map(item => [item.id, item]));
      const seenCursors = new Set<string>();
      let nextCursor = first.nextCursor;
      // Re-read the portion already on screen before replacing it, so a refresh does not collapse the scroll range.
      while (accept() && nextCursor && items.size < loadedCount) {
        if (seenCursors.has(nextCursor)) throw new Error('账单分页游标重复');
        seenCursors.add(nextCursor);
        const next = await read(nextCursor);
        for (const item of next.items) {
          if (!items.has(item.id)) items.set(item.id, item);
        }
        nextCursor = next.items.length ? next.nextCursor : null;
      }
      if (!accept()) return;
      const nextItems = [...items.values()];
      setPage(current => {
        const ready: PageState = { ...first, nextCursor, key, status: 'ready', moreLoading: false, error: '', items: nextItems };
        if (mode === 'reset') return ready;
        const seen = new Set(current.items.map(item => item.id));
        return { ...ready, items: [...current.items, ...nextItems.filter(item => !seen.has(item.id))] };
      });
    } catch (error) {
      if (!accept()) { return; }
      if (mode === 'reset') attempted.current = null;
      const message = error instanceof ApiError && error.status === 401 ? '登录已失效，请重新登录' :
        error instanceof ApiError && error.status === 403 ? '没有读取当前账本的权限，请核对账号' :
        mode === 'more' && error instanceof ApiError && error.status === 400 ? '分页已失效，请重新读取账单' :
        '账单暂时无法读取，请检查网络后重试';
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      setPage(current => retained && current.key === key && current.status === 'ready' && !denied
        ? { ...current, moreLoading: false, error: mode === 'reset' ? '账单刷新失败，当前显示上次读取的内容' : message }
        : { ...empty(key), status: 'error', error: message });
    } finally {
      scope.signal.removeEventListener('abort', abort);
      if (request.current?.controller === controller) request.current = null;
    }
  }, [manager, key, from, to, direction, categoryId, limit, enabled, retained]);
  useEffect(() => () => {
    request.current?.controller.abort();
    request.current = null;
    attempted.current = null;
  }, [load]);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    const needsRefresh = () => {
      const last = attempted.current;
      return !retained || last?.key !== key || last.revision !== latestRevision.current ||
        Date.now() - last.at >= ledgerRefreshAfterMs;
    };
    let cancel: (() => void) | undefined;
    if (needsRefresh()) {
      const refresh = () => { if (needsRefresh()) load('reset').catch(() => undefined); };
      if (retained && currentPage.current.key === key && currentPage.current.status === 'ready') {
        cancel = afterTabPaint(refresh);
      } else {
        refresh();
      }
    }
    return () => {
      focused.current = false;
      cancel?.();
      if (!retained) {
        request.current?.controller.abort();
        request.current = null;
      }
    };
  }, [key, load, retained]));
  useEffect(() => {
    if ((retained && attempted.current?.key !== key) ||
      (focused.current && attempted.current?.revision !== revision)) load('reset').catch(() => undefined);
  }, [key, load, retained, revision]);
  // A write can finish after the user changes filters. Refresh the current query, not its old closure.
  const currentLoad = useRef(load); currentLoad.current = load;
  const reload = useCallback(() => currentLoad.current('reset'), []);
  const visible = page.key === key && session.status === 'authenticated' ? page : empty(key);
  return { ...visible, loading: visible.status === 'loading', load, reload };
}
