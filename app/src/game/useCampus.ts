import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { Built, CampusSnapshot, syncCampus } from './campus';

export type CampusStatus = 'loading' | 'ready' | 'off' | 'error';
export type CampusNotice = 'quotaFull' | 'landFull';

/**
 * 首页校园：获得焦点时补建并取回快照，记一笔成功后再补建一次（#127 建议的调用时机）。
 * - 503 GAME_UNAVAILABLE → off：首页回到原布局；
 * - 其他失败 → error：同样回到原布局，可重试；已有快照时保留画面，只提示未同步。
 * 本次新建的楼进入 arrivals 队列，地图播放完落地动画后调用 settle 移出。
 */
export function useCampus() {
  const { manager, state: session } = useSession();
  const [campus, setCampus] = useState<CampusSnapshot>();
  const [status, setStatus] = useState<CampusStatus>('loading');
  const [arrivals, setArrivals] = useState<Built[]>([]);
  const [notice, setNotice] = useState<CampusNotice | null>(null);
  const running = useRef(false);
  const again = useRef<'focus' | 'entry' | null>(null);
  const focused = useRef(false);
  const owner = useRef(session.userId);

  useEffect(() => {
    if (owner.current === session.userId) return;
    owner.current = session.userId;
    setCampus(undefined); setStatus('loading'); setArrivals([]); setNotice(null);
  }, [session.userId]);

  const refresh = useCallback(async (reason: 'focus' | 'entry' = 'focus') => {
    if (running.current) {
      // 进行中的补建可能早于刚保存的账目开始，结束后再补建一次。
      again.current = again.current === 'entry' ? 'entry' : reason;
      return;
    }
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    running.current = true;
    try {
      const result = await syncCampus(scope.client, scope.signal);
      if (!scope.current() || !focused.current) return;
      setCampus(result.campus);
      setStatus('ready');
      if (result.built.length) setArrivals(queue => [...queue, ...result.built.filter(item => !queue.some(q => q.building.id === item.building.id))]);
      if (reason === 'entry' && result.built.length === 0) {
        setNotice(result.landFull ? 'landFull' : result.campus.quota.used >= result.campus.quota.limit ? 'quotaFull' : null);
      } else {
        // 跨日或腾出空地后，旧提示不再成立；地块仍满时保留。
        setNotice(result.landFull ? 'landFull' : null);
      }
    } catch (failure) {
      if (!scope.current() || !focused.current) return;
      if (failure instanceof ApiError && failure.code === 'GAME_UNAVAILABLE') {
        setCampus(undefined); setArrivals([]); setStatus('off');
      } else setStatus('error');
    } finally {
      running.current = false;
      const next = again.current;
      again.current = null;
      if (next && focused.current) refresh(next).catch(() => undefined);
    }
  }, [manager]);

  useFocusEffect(useCallback(() => {
    if (!session.userId) return;
    focused.current = true;
    refresh('focus').catch(() => undefined);
    return () => { focused.current = false; again.current = null; };
  }, [refresh, session.userId]));

  const settle = useCallback((ids: string[]) => {
    setArrivals(queue => queue.filter(item => !ids.includes(item.building.id)));
  }, []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  return { campus, status, arrivals, notice, refresh, settle, dismissNotice };
}
