import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { FormOperation, requestId } from '../auth/operations';
import type { ScheduleFocusRefresh } from '../navigation/afterTabPaint';
import {
  Building, Built, CampusSnapshot, CitizenAction, demolishBuilding, mergeBuildings, parseCampus, type SeasonRecord, submitCitizenAction, syncCampus,
} from './campus';
import { clearCampusEntry, recentCampusEntry } from './campusRecentEntry';
import { FAMILY_ART } from './campusLayout';

export type CampusStatus = 'loading' | 'ready' | 'off' | 'error';
export type CampusNotice = 'quotaFull' | 'landFull';
type CampusEntryResult = { id: string; building?: Building; notice: CampusNotice | null };
/** 合成、拆除成功后地图要播的一段动画：被并掉 / 拆掉的楼按旧样子退场，保留的楼升级弹一下。 */
export type CampusEffect =
  | { kind: 'merge'; kept: Building; removed: Building }
  | { kind: 'demolish'; removed: Building };
/** done：成功；retry：结果未确认，保留原键，可按原操作重试；其他失败需重新选择。 */
export type ActionOutcome = { status: 'done' | 'retry' | 'failed'; message: string };
type RefreshReason = 'focus' | 'entry' | 'vault';
type CitizenOutcome = ActionOutcome & { collected?: number };

/** 结果未知（网络断开、超时、服务端无法确认）时必须用原键重试，不能换新键。 */
const UNKNOWN = new Set(['NETWORK_ERROR', 'TIMEOUT', 'SERVICE_UNAVAILABLE', 'INVALID_RESPONSE']);

function failureText(failure: unknown) {
  const code = failure instanceof ApiError ? failure.code : '';
  switch (code) {
    case 'GAME_COINS_INSUFFICIENT': return '青禾币不够了，校园已刷新';
    case 'GAME_MAX_LEVEL': return '这栋楼已经是最高级了';
    case 'GAME_MERGE_INVALID': return '这两栋楼已经不能合成了，校园已刷新';
    case 'GAME_BUILDING_INVALID': return '这栋楼已经不在了，校园已刷新';
    case 'GAME_CITIZEN_INVALID': return '这位同学的状态已变化，请刷新后再选择';
    case 'GAME_JOB_FULL': return '这个岗位已经满了，请选择其他楼';
    case 'IDEMPOTENCY_CONFLICT': return '无法用原请求确认结果，请核对当前校园状态';
    case 'IDEMPOTENCY_RESULT_UNAVAILABLE': return '这次操作早已完成，校园已刷新';
    case 'GAME_UNAVAILABLE': return '青禾校园暂未开放';
    default: return UNKNOWN.has(code) ? '网络不稳，结果还没确认，请再点一次确认' : '操作没有成功，请稍后再试';
  }
}

/**
 * 首页校园：获得焦点时补建并取回快照，记一笔成功后再补建一次（#127 建议的调用时机）。
 * 游戏未开放或读取失败时保留校园首页。已有快照时可继续查看上次读取的地图。
 * 本次新建的楼进入 arrivals 队列，地图播放完落地动画后调用 settle 移出。
 */
export function useCampus(scheduleRefresh: ScheduleFocusRefresh) {
  const { manager, state: session } = useSession();
  const [campus, setCampus] = useState<CampusSnapshot>();
  const [status, setStatus] = useState<CampusStatus>('loading');
  const [arrivals, setArrivals] = useState<Built[]>([]);
  const [buildAdvice, setBuildAdvice] = useState<Built>();
  const [entryResult, setEntryResult] = useState<CampusEntryResult>();
  const [notice, setNotice] = useState<CampusNotice | null>(null);
  const running = useRef(false);
  const again = useRef<RefreshReason | null>(null);
  const focused = useRef(false);
  const owner = useRef(session.userId);
  // 每次合成、拆除生效都加一；补建结果若早于它开始，就是旧快照，丢弃后重读。
  const epoch = useRef(0);
  const [effect, setEffect] = useState<CampusEffect | null>(null);
  const [busy, setBusy] = useState(false);
  const operation = useRef(new FormOperation());
  const writing = useRef(false);
  const pendingCitizen = useRef<{ action: CitizenAction; key: string } | null>(null);
  const [citizenPending, setCitizenPending] = useState<CitizenAction | null>(null);
  const [firstResident, setFirstResident] = useState<{ name: string }>();
  const [seasonResult, setSeasonResult] = useState<SeasonRecord>();
  const lastResult = useRef('');
  const currentSeason = useRef('');

  const captureSeasonResult = useCallback(({ settledSeason, season }: CampusSnapshot) => {
    if (settledSeason && season >= currentSeason.current && settledSeason.season > lastResult.current) {
      lastResult.current = settledSeason.season;
      setSeasonResult(settledSeason);
    }
  }, []);
  const dismissSeasonResult = useCallback(() => setSeasonResult(undefined), []);
  const acceptCampus = useCallback((snapshot: CampusSnapshot) => {
    if (snapshot.season < currentSeason.current) return;
    if (currentSeason.current && snapshot.season > currentSeason.current) {
      setArrivals([]); setBuildAdvice(undefined); setNotice(null);
    }
    captureSeasonResult(snapshot);
    currentSeason.current = snapshot.season;
    setCampus(snapshot);
  }, [captureSeasonResult]);

  useEffect(() => {
    if (owner.current === session.userId) return;
    owner.current = session.userId;
    setCampus(undefined); setStatus('loading'); setArrivals([]); setBuildAdvice(undefined); setNotice(null); setEffect(null);
    setEntryResult(undefined);
    operation.current.clear();
    pendingCitizen.current = null;
    setCitizenPending(null);
    setFirstResident(undefined);
    lastResult.current = '';
    currentSeason.current = '';
    dismissSeasonResult();
  }, [session.userId, dismissSeasonResult]);

  const refresh = useCallback(async (reason: RefreshReason = 'focus', fromWrite = false) => {
    if (running.current || (writing.current && !fromWrite)) {
      if (reason === 'vault') return;
      // 进行中的补建可能早于刚保存的账目开始，结束后再补建一次。
      again.current = again.current === 'entry' ? 'entry' : reason;
      return;
    }
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const entryAtStart = recentCampusEntry(manager);
    running.current = true;
    const started = epoch.current;
    try {
      if (reason === 'vault') {
        const snapshot = parseCampus(await scope.client.get('/game/campus', { signal: scope.signal }));
        if (scope.current()) {
          captureSeasonResult(snapshot);
          if (focused.current && started === epoch.current) acceptCampus(snapshot);
        }
        return;
      }
      const result = await syncCampus(scope.client, scope.signal);
      if (scope.current()) captureSeasonResult(result.campus);
      if (!scope.current() || !focused.current) return;
      if (started !== epoch.current) {
        again.current = again.current ?? reason;
        return;
      }
      acceptCampus(result.campus);
      setStatus('ready');
      if (result.built.length) setArrivals(queue => [...queue, ...result.built.filter(item => !queue.some(q => q.building.id === item.building.id))]);
      const entry = recentCampusEntry(manager);
      const built = entry && result.built.find(item => item.entry.id === entry.id);
      // 已在途的首页同步可能正好建了这笔账；只有匹配时才消耗较新的记账。
      const checkedEntry = entry && (built || entry === entryAtStart);
      const quotaFull = checkedEntry && !built && result.campus.quota.used >= result.campus.quota.limit;
      const nextNotice = result.landFull ? 'landFull' : quotaFull ? 'quotaFull' : null;
      if (checkedEntry) {
        clearCampusEntry(manager, entry);
        setBuildAdvice(built);
        setEntryResult({ id: entry.id, building: built?.building, notice: nextNotice });
      }
      setNotice(nextNotice);
    } catch (failure) {
      if (reason === 'vault' || !scope.current() || !focused.current || started !== epoch.current) return;
      setBuildAdvice(undefined);
      if (failure instanceof ApiError && failure.code === 'GAME_UNAVAILABLE') {
        setCampus(undefined); setArrivals([]); setStatus('off');
      } else setStatus('error');
    } finally {
      running.current = false;
      if (!writing.current) {
        const next = again.current;
        again.current = null;
        if (next && focused.current) refresh(next).catch(() => undefined);
      }
    }
  }, [manager, acceptCampus, captureSeasonResult]);

  const earning = status === 'ready' && !!campus?.vault && campus.vault.amount < campus.vault.cap &&
    campus.buildings.some(item => item.hourlyRate > 0);
  useFocusEffect(useCallback(() => {
    if (!earning) return;
    const timer = setInterval(() => { if (!writing.current) refresh('vault'); }, 30_000);
    return () => clearInterval(timer);
  }, [earning, refresh]));

  useFocusEffect(useCallback(() => {
    if (!session.userId) return;
    focused.current = true;
    const cancel = scheduleRefresh(() => { refresh('focus').catch(() => undefined); });
    return () => {
      focused.current = false;
      cancel?.();
      again.current = null;
      const entry = recentCampusEntry(manager);
      if (entry) clearCampusEntry(manager, entry);
      setBuildAdvice(undefined);
    };
  }, [manager, refresh, scheduleRefresh, session.userId]));

  const settle = useCallback((ids: string[]) => {
    setArrivals(queue => queue.filter(item => !ids.includes(item.building.id)));
  }, []);
  const dismissNotice = useCallback(() => setNotice(null), []);
  const dismissBuildAdvice = useCallback(() => setBuildAdvice(undefined), []);
  const finishWrite = useCallback(() => {
    writing.current = false;
    setBusy(false);
    const queued = again.current;
    if (queued && focused.current) {
      again.current = null;
      refresh(queued);
    }
  }, [refresh]);

  /** 合成或拆除：同一操作（同楼、同动作）未确认前一直用同一个幂等键。 */
  const mutate = useCallback(async (
    body: { kind: 'merge'; ids: [string, string] } | { kind: 'demolish'; id: string },
    apply: (scope: ReturnType<typeof manager.scope>, key: string) => Promise<{ campus: CampusSnapshot; effect: CampusEffect; message: string }>,
  ): Promise<ActionOutcome> => {
    if (writing.current) return { status: 'failed', message: '上一个操作还在进行' };
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return { status: 'failed', message: '登录状态已变化，请重试' }; }
    writing.current = true; setBusy(true);
    const key = operation.current.for(body);
    try {
      const result = await apply(scope, key);
      operation.current.clear();
      if (!scope.current()) return { status: 'failed', message: '' };
      epoch.current += 1;
      acceptCampus(result.campus);
      setStatus('ready');
      setEffect(result.effect);
      return { status: 'done', message: result.message };
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : '';
      if (UNKNOWN.has(code)) return { status: 'retry', message: failureText(failure) };
      operation.current.clear();
      if (scope.current() && focused.current) refresh('focus', true);
      return { status: 'failed', message: failureText(failure) };
    } finally {
      finishWrite();
    }
  }, [manager, refresh, finishWrite, acceptCampus]);

  const merge = useCallback((a: Building, b: Building) => mutate(
    { kind: 'merge', ids: [a.id, b.id] },
    async (scope, key) => {
      const result = await mergeBuildings(scope.client, [a.id, b.id], key, scope.signal);
      const removed = result.building.id === a.id ? b : a;
      return {
        campus: result.campus,
        effect: { kind: 'merge', kept: result.building, removed },
        message: `合成成功：${FAMILY_ART[result.building.family].name}升到 Lv${result.building.level}`,
      };
    }), [mutate]);

  const demolish = useCallback((target: Building) => mutate(
    { kind: 'demolish', id: target.id },
    async (scope, key) => {
      const result = await demolishBuilding(scope.client, target.id, key, scope.signal);
      return {
        campus: result.campus,
        effect: { kind: 'demolish', removed: target },
        message: `已拆除，返还 ${result.refunded} 青禾币`,
      };
    }), [mutate]);

  const citizenWrite = useCallback(async (action?: CitizenAction): Promise<CitizenOutcome> => {
    if (writing.current) return { status: 'failed', message: '上一个操作还在进行' };
    const previous = pendingCitizen.current;
    if (action && previous) return { status: 'retry', message: '上次操作尚未确认，请先重试原操作' };
    const target = previous?.action ?? action;
    if (!target) return { status: 'failed', message: '' };

    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return { status: 'failed', message: '登录状态已变化，请重试' }; }
    writing.current = true;
    setBusy(true);
    let key: string | undefined;
    try {
      key = previous?.key ?? requestId();
      const result = await submitCitizenAction(scope.client, target, key, scope.signal);
      if (!scope.current()) return { status: 'failed', message: '' };
      pendingCitizen.current = null;
      setCitizenPending(null);
      epoch.current += 1;
      // 原键重放拿到的是历史回执。用新快照更新余额和档案。
      captureSeasonResult(result.campus);
      if (previous) await refresh('focus', true);
      else {
        acceptCampus(result.campus);
        setStatus('ready');
      }
      if (!scope.current()) return { status: 'failed', message: '' };
      if (result.kind === 'collect') {
        return { status: 'done', collected: result.collected,
          message: result.collected ? `领取了 ${result.collected} 青禾币` : '现在没有可领取的整币' };
      }
      if (result.kind === 'invite' && result.campus.citizens.filter(item => item.status === 'resident').length === 1) {
        setFirstResident({ name: result.citizen.name });
      }
      return { status: 'done', message: result.kind === 'invite' ? `${result.citizen.name}已入住` :
        result.citizen.buildingId ? `${result.citizen.name}已到岗` : `${result.citizen.name}已离岗` };
    } catch (failure) {
      if (!scope.current()) return { status: 'failed', message: '' };
      const api = failure instanceof ApiError ? failure : undefined;
      if (key && api && (UNKNOWN.has(api.code) || api.code === 'REQUEST_IN_PROGRESS' ||
        (previous && api.code === 'GAME_UNAVAILABLE') ||
        ((api.status ?? 0) >= 500 && api.code !== 'GAME_UNAVAILABLE'))) {
        pendingCitizen.current = { action: target, key };
        setCitizenPending(target);
        return { status: 'retry', message: '结果还没确认，可以重试原操作' };
      }
      pendingCitizen.current = null;
      setCitizenPending(null);
      if (focused.current) await refresh('focus', true);
      return { status: 'failed', message: failureText(failure) };
    } finally {
      finishWrite();
    }
  }, [manager, refresh, finishWrite, acceptCampus, captureSeasonResult]);

  /** 动画播完：腾出的地块今天还能补建，再同步一次。 */
  const finishEffect = useCallback(() => {
    setEffect(null);
    if (focused.current) refresh('focus').catch(() => undefined);
  }, [refresh]);

  return { campus, status, arrivals, buildAdvice, entryResult, notice, refresh, settle, dismissNotice, dismissBuildAdvice,
    seasonResult, dismissSeasonResult, captureSeasonResult,
    merge, demolish, effect, finishEffect, busy, citizenWrite, citizenPending, firstResident };
}
