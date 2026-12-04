import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
import { rememberCampusEntry } from '../../game/campusRecentEntry';
import { notifyLedgerChanged } from './ledgerChanges';
import {
  buildCreateBody, classifyFailure, pendingAddStore, type AddPayload, type PendingAdd,
} from './addEntry';
import {
  categoryEvents, classifyCategoryFailure, type CategoryEditorActions,
} from './customCategory';
import {
  countCategoryEntries, createCategory, createEntry, deleteCategory, listCategories, type Category,
} from './ledgerApi';

export type CategoryStatus = 'loading' | 'ready' | 'error';

const SESSION_LOST = '登录状态已失效，请重新登录后再记账';
const SESSION_LOST_CATEGORY = '登录状态已失效，请重新登录后再操作';

/**
 * 记一笔面板的打开、分类读取与提交（首页、账单页共用）。
 * 只有收到成功响应才关闭面板并回调 onSaved；结果未确认时保留原键与原表单值并锁定表单。
 */
export function useAddEntry(onSaved?: () => void) {
  const { manager, state } = useSession();
  const userId = state.status === 'authenticated' ? state.userId : undefined;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lastSavedAt, setLastSavedAt] = useState<number>();
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryStatus, setCategoryStatus] = useState<CategoryStatus>('loading');
  const [pending, setPending] = useState<PendingAdd | undefined>(
    () => (userId ? pendingAddStore.get(userId) : undefined),
  );
  const form = useRef(new FormOperation());
  const locked = useRef(false);
  const categorySeq = useRef(0);
  const createForm = useRef(new FormOperation());
  const deleteForm = useRef(new FormOperation());
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;

  useEffect(() => {
    if (lastSavedAt === undefined) return;
    const timer = setTimeout(() => setLastSavedAt(undefined), 3000);
    return () => clearTimeout(timer);
  }, [lastSavedAt]);

  const notifySaved = () => {
    setLastSavedAt(Date.now());
    savedRef.current?.();
  };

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
      const entry = await createEntry(scope.client, buildCreateBody(payload), key, scope.signal);
      // 成功即确认原操作已记下，即使期间已换号也要清掉该用户的待确认记录。
      pendingAddStore.clear(owner);
      form.current.clear();
      if (!scope.current()) return;
      rememberCampusEntry(manager, entry?.id, scope.current);
      notifyLedgerChanged(scope.signal);
      setOpen(false);
      notifySaved();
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

  /**
   * 自定义分类的新建与删除（PRD §10）。结果未确认时保留原请求标识：
   * 原样再点“添加”/“删除”会复用同一标识，服务端按原结果返回，不会重复新建。
   */
  const categoryActions: CategoryEditorActions = {
    create: async body => {
      let scope: ReturnType<typeof manager.scope>;
      try {
        scope = manager.scope();
      } catch {
        return { ok: false, message: SESSION_LOST_CATEGORY, unknown: false };
      }
      const owner = userId;
      try {
        const created = await createCategory(scope.client, body, createForm.current.for(body), scope.signal);
        createForm.current.clear();
        if (!scope.current()) return { ok: false, message: '', unknown: false };
        categorySeq.current += 1; // 作废进行中的旧列表读取，避免覆盖新分类
        setCategories(list => (list.some(item => item.id === created.id) ? list : [...list, created]));
        if (owner) categoryEvents.emit({ userId: owner });
        return { ok: true, category: created };
      } catch (caught) {
        const failure = classifyCategoryFailure(caught);
        if (failure.kind === 'unknown') {
          return { ok: false, unknown: true,
            message: '网络或服务异常，分类可能已经添加。再点“添加”可确认结果，不会重复添加' };
        }
        createForm.current.clear();
        return { ok: false, message: failure.message, unknown: false };
      }
    },
    count: async id => {
      try {
        const scope = manager.scope();
        return await countCategoryEntries(scope.client, id, scope.signal);
      } catch {
        return null;
      }
    },
    remove: async category => {
      let scope: ReturnType<typeof manager.scope>;
      try {
        scope = manager.scope();
      } catch {
        return { ok: false, message: SESSION_LOST_CATEGORY, unknown: false };
      }
      const owner = userId;
      const removed = () => {
        deleteForm.current.clear();
        if (!scope.current()) return;
        categorySeq.current += 1;
        setCategories(list => list.filter(item => item.id !== category.id));
        if (owner) categoryEvents.emit({ userId: owner, deletedId: category.id });
      };
      try {
        await deleteCategory(scope.client, category.id, deleteForm.current.for({ id: category.id }), scope.signal);
        removed();
        return { ok: true };
      } catch (caught) {
        const failure = classifyCategoryFailure(caught);
        if (failure.kind === 'unknown') {
          return { ok: false, unknown: true,
            message: '网络或服务异常，分类可能已经删除。再点“删除”可确认结果' };
        }
        deleteForm.current.clear();
        if (failure.kind === 'rejected' && failure.code === 'NOT_FOUND') {
          // 已不存在（例如上一次删除其实已成功）：按已删除处理。
          removed();
          return { ok: true };
        }
        if (failure.kind === 'rejected' && failure.code === 'CATEGORY_IN_USE') {
          let count: number | null = null;
          try {
            count = await countCategoryEntries(scope.client, category.id, scope.signal);
          } catch {
            count = null;
          }
          return { ok: false, message: failure.message, unknown: false, inUse: { count } };
        }
        return { ok: false, message: failure.message, unknown: false };
      }
    },
  };

  return {
    open, show, close, busy, error, categories, categoryStatus,
    reloadCategories: loadCategories, pending, save, retry, abandon, categoryActions,
    savedNotice: lastSavedAt === undefined ? '' : '已记一笔',
    onInstallmentSaved: notifySaved,
  };
}
