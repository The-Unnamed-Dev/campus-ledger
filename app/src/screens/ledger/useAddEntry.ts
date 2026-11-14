import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
import {
  buildCreateBody, classifyFailure, pendingAddStore, type AddPayload, type PendingAdd,
} from './addEntry';
import { createEntry, listCategories, type Category } from './ledgerApi';

export type CategoryStatus = 'loading' | 'ready' | 'error';

const SESSION_LOST = '登录状态已失效，请重新登录后再记账';

/**
 * 记一笔面板的打开、分类读取与提交（首页、账单页共用）。
 * 只有收到成功响应才关闭面板并回调 onSaved；结果未确认时保留原键与原表单值并锁定表单。
 */
export function useAddEntry(onSaved: () => void) {
  const { manager, state } = useSession();
  const userId = state.status === 'authenticated' ? state.userId : undefined;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryStatus, setCategoryStatus] = useState<CategoryStatus>('loading');
  const [pending, setPending] = useState<PendingAdd | undefined>(
    () => (userId ? pendingAddStore.get(userId) : undefined),
  );
  const form = useRef(new FormOperation());
  const locked = useRef(false);
  const categorySeq = useRef(0);
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;

  useEffect(() => {
    const sync = () => setPending(userId ? pendingAddStore.get(userId) : undefined);
    sync();
    return pendingAddStore.subscribe(sync);
  }, [userId]);

  const loadCategories = useCallback(async () => {
    const seq = ++categorySeq.current;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setCategoryStatus('error');
      return;
    }
    setCategoryStatus('loading');
    try {
      const list = await listCategories(scope.client, scope.signal);
      if (seq !== categorySeq.current || !scope.current()) return;
      setCategories(Array.isArray(list) ? list : []);
      setCategoryStatus('ready');
    } catch {
      if (seq !== categorySeq.current || !scope.current()) return;
      setCategoryStatus('error');
    }
  }, [manager]);

  const show = useCallback(() => {
    setError('');
    setOpen(true);
    loadCategories().catch(() => undefined);
  }, [loadCategories]);

  const close = useCallback(() => {
    if (locked.current) return;
    setOpen(false);
    setError('');
  }, []);

  const run = async (payload: AddPayload, key: string, retry: boolean) => {
    if (locked.current || !userId) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setError(SESSION_LOST);
      return;
    }
    const owner = userId;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      await createEntry(scope.client, buildCreateBody(payload), key, scope.signal);
      // 成功即确认原操作已记下，即使期间已换号也要清掉该用户的待确认记录。
      pendingAddStore.clear(owner);
      form.current.clear();
      if (!scope.current()) return;
      setOpen(false);
      savedRef.current();
    } catch (caught) {
      const failure = classifyFailure(caught, retry);
      if (failure.kind === 'pending' || failure.kind === 'conflict') {
        pendingAddStore.set(owner, { key, payload, kind: failure.kind, message: failure.message });
      } else {
        // 明确没有入账：之后的提交是新操作，换新键。
        form.current.clear();
        if (scope.current()) setError(failure.message);
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const save = (payload: AddPayload) => {
    if (pending) return;
    run(payload, form.current.for(payload), false).catch(() => undefined);
  };

  const retry = () => {
    if (pending?.kind !== 'pending') return;
    run(pending.payload, pending.key, true).catch(() => undefined);
  };

  /** 放弃确认原操作：原操作可能已经记下，由用户到账单核对。 */
  const abandon = () => {
    if (locked.current || !userId) return;
    pendingAddStore.clear(userId);
    form.current.clear();
    setError('');
    setOpen(false);
  };

  return {
    open, show, close, busy, error, categories, categoryStatus,
    reloadCategories: loadCategories, pending, save, retry, abandon,
  };
}
