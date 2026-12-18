import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { requestId } from '../../auth/operations';
import {
  classificationActive, classificationError, classificationNotice, getClassification, latestClassification,
  startClassification, validClassificationRange, type ClassificationJob, type ClassificationRange,
  type PendingClassification,
} from './classificationApi';
import { classificationStorage } from './classificationStorage';

type ViewState = {
  job: ClassificationJob | null;
  pending?: PendingClassification;
  ready: boolean;
  busy: boolean;
  error: string;
};
const initial: ViewState = { job: null, ready: false, busy: false, error: '' };
const activeRequests = new Set<string>();
const pollMs = 2500;

export function useClassification(visible: boolean, onTerminal: () => void) {
  const { manager, state: { userId } } = useSession();
  const focused = useIsFocused();
  const owner = useMemo(() => ({
    storage: userId ? classificationStorage(manager.baseUrl, userId) : null,
    scopeKey: JSON.stringify([manager.baseUrl, userId]),
    mounted: true,
    view: initial,
    refreshed: new Set<string>(),
  }), [manager, userId]);
  const [snapshot, setSnapshot] = useState({ owner, value: initial });
  const current = snapshot.owner === owner ? snapshot.value : initial;
  const onTerminalRef = useRef(onTerminal);
  onTerminalRef.current = onTerminal;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(() => {
    owner.mounted = true;
    return () => { owner.mounted = false; };
  }, [owner]);

  const update = useCallback((change: Partial<ViewState>) => {
    if (!owner.mounted) return;
    owner.view = { ...owner.view, ...change };
    setSnapshot({ owner, value: owner.view });
  }, [owner]);

  const execute = useCallback(async (action: 'refresh' | 'start' | 'retry', dates?: ClassificationRange) => {
    const { storage } = owner;
    if (!storage || !owner.mounted) return;
    if (activeRequests.has(owner.scopeKey)) {
      if (action === 'refresh' && !owner.view.busy) {
        update({ error: '另一个账单页面正在核对原任务，请稍后重新查询。' });
      }
      return;
    }
    if (action === 'start' && (!owner.view.ready || owner.view.job || owner.view.pending)) return;
    activeRequests.add(owner.scopeKey);
    update({ busy: true, error: '' });
    let scope: ReturnType<typeof manager.scope> | undefined;
    let request: PendingClassification | undefined;
    const live = () => owner.mounted && scope?.current();
    const show = (job: ClassificationJob | null) => {
      if (!live()) return;
      const terminal = Boolean(job && !classificationActive(job));
      // 仅在弹窗开着时回显本次完成结果；弹窗已关闭时只刷新账单，不保留终态供下次重开回显。
      update({ job: terminal && !visibleRef.current ? null : job, ready: true });
      if (job && terminal && !owner.refreshed.has(job.operationId)) {
        owner.refreshed.add(job.operationId);
        onTerminalRef.current();
      }
    };
    const clear = async () => {
      try {
        await storage.clear();
        if (live()) update({ pending: undefined });
        return true;
      } catch {
        if (live()) update({ error: '无法清理本机原请求，请重新查询后再发起下一次分类。' });
        return false;
      }
    };

    try {
      scope = manager.scope();
      try {
        request = await storage.read();
      } catch {
        if (live()) update({ ready: false, error: '无法读取本机原分类请求，请解锁手机后重试。' });
        return;
      }
      if (!live()) return;
      update({ pending: request });
      if (request) {
        if (action !== 'retry') {
          const job = await getClassification(scope.client, request.operationId, scope.signal);
          if (job.startOn !== request.startOn || job.endOn !== request.endOn) {
            throw new ApiError('INVALID_RESPONSE', '原分类日期与本机记录不一致');
          }
          show(job);
          await clear();
          return;
        }
      } else if (action !== 'start' || !dates || !validClassificationRange(dates)) {
        const job = owner.view.job;
        if (job && classificationActive(job)) {
          show(await getClassification(scope.client, job.operationId, scope.signal));
        } else {
          const latest = await latestClassification(scope.client, scope.signal);
          // 重开弹窗只恢复进行中任务；历史已结束任务不再回显，直接进编辑态。
          show(latest && classificationActive(latest) ? latest : null);
        }
        return;
      } else {
        request = { ...dates, operationId: requestId().slice(0, 32), noticeVersion: classificationNotice };
        try {
          await storage.save(request);
        } catch {
          if (live()) update({ ready: false, error: '本机未能确认保存分类请求，请先重新查询。' });
          return;
        }
        if (!live()) return;
        update({ pending: request });
      }

      let accepted: ClassificationJob;
      try {
        accepted = await startClassification(scope.client, request, scope.signal);
      } catch (error) {
        const failure = classificationError(error);
        if (!failure.rejected) throw error;
        if (!await clear() || !live()) return;
        if (failure.existing) {
          update({ ready: false });
          show(await getClassification(scope.client, failure.existing, scope.signal));
        } else {
          update({ job: null, ready: true, error: failure.message });
        }
        return;
      }
      show(accepted);
      await clear();
    } catch (error) {
      if (owner.mounted && (!scope || scope.current())) {
        const message = request && action === 'refresh' && error instanceof ApiError && error.status === 404
          ? '尚无法确认原任务。可以重新查询，或用原请求重试。'
          : classificationError(error).message;
        update({
          error: message,
          ready: action === 'refresh' && !owner.view.job && !owner.view.pending ? false : owner.view.ready,
        });
      }
    } finally {
      activeRequests.delete(owner.scopeKey);
      update({ busy: false });
    }
  }, [manager, owner, update]);

  const refresh = useCallback(() => execute('refresh'), [execute]);
  const active = classificationActive(current.job);
  useEffect(() => {
    if (!focused || !visible) return;
    refresh().catch(() => undefined);
  }, [focused, visible, refresh]);

  useEffect(() => {
    if (!focused || (!visible && !active)) return;
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active' && (active || !!owner.view.pending || !owner.view.ready)) {
        refresh().catch(() => undefined);
      }
    });
    const timer = active ? setInterval(() => {
      if (AppState.currentState === 'active') refresh().catch(() => undefined);
    }, pollMs) : undefined;
    return () => { subscription.remove(); clearInterval(timer); };
  }, [active, focused, owner, refresh, visible]);

  const dismissCompleted = useCallback(() => {
    if (owner.view.job && !classificationActive(owner.view.job) && !owner.view.pending) {
      update({ job: null, error: '' });
    }
  }, [owner, update]);

  useEffect(() => {
    if (!visible) {
      dismissCompleted();
    }
  }, [visible, dismissCompleted]);

  return {
    ...current,
    active,
    refresh,
    start: (dates: ClassificationRange) => execute('start', dates),
    retry: () => execute('retry'),
    dismissCompleted,
    prepare: () => {
      if (owner.view.pending || activeRequests.has(owner.scopeKey)) return;
      update({ job: null, error: '', ready: true });
    },
  };
}
