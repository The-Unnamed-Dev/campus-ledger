import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { requestId } from '../auth/operations';
import type { ScheduleFocusRefresh } from '../navigation/afterTabPaint';
import { EngagementSummary, loadSummary } from './engagement';

type SummarySnapshot = { value: EngagementSummary; expiresAt: number; current: () => boolean };

export function useEngagement(scheduleRefresh?: ScheduleFocusRefresh) {
  const { manager, state: session } = useSession();
  const [snapshot, setSnapshot] = useState<SummarySnapshot>();
  const summary = snapshot?.current() && snapshot.expiresAt > Date.now() ? snapshot.value : undefined;
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [checkInReward, setCheckInReward] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [unavailableKey, setUnavailableKey] = useState('');
  const inFlight = useRef<object | undefined>(undefined);
  const sequence = useRef(0), writing = useRef(false), focused = useRef(false);
  const reload = useCallback(async (afterWrite = false) => {
    if (inFlight.current && !afterWrite) return;
    const version = ++sequence.current;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const request = {};
    inFlight.current = request;
    const startedAt = Date.now();
    try {
      const result = await loadSummary(scope.client, scope.signal);
      if (scope.current() && focused.current && sequence.current === version) {
        // Anchor the business-day deadline to elapsed time from the request, even if the device clock differs.
        const expiresAt = startedAt + Date.parse(result.nextResetAt) - Date.parse(result.serverNow);
        setSnapshot({ value: result, expiresAt, current: scope.current });
        setError('');
      }
    } catch {
      if (scope.current() && focused.current && sequence.current === version) setError('积分和任务暂时无法读取，请重试');
    } finally {
      if (inFlight.current === request) inFlight.current = undefined;
    }
  }, [manager]);
  useEffect(() => {
    if (!snapshot) return;
    const timer = setTimeout(() => {
      setSnapshot(current => current === snapshot ? undefined : current);
      if (focused.current) reload();
    }, Math.max(0, snapshot.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [reload, snapshot]);

  useFocusEffect(useCallback(() => {
    if (!session.userId) return;
    focused.current = true;
    setMessage(''); setCheckInReward(undefined); setBusy(writing.current); setUnavailableKey('');
    const cancel = scheduleRefresh?.(() => { reload(); });
    if (!scheduleRefresh) reload();
    const timer = setInterval(() => { if (AppState.currentState === 'active') reload(); }, 10000);
    const listener = AppState.addEventListener('change', next => { if (next === 'active') reload(); });
    return () => {
      focused.current = false;
      cancel?.();
      sequence.current++;
      inFlight.current = undefined;
      clearInterval(timer);
      listener.remove();
    };
  }, [reload, scheduleRefresh, session.userId]));

  const checkIn = async () => {
    if (writing.current || error || !snapshot?.current() || snapshot.expiresAt <= Date.now() || !summary || !session.userId) return;
    writing.current = true; setBusy(true); setMessage('');
    const userId = session.userId;
    let scope: ReturnType<typeof manager.scope> | undefined;
    try {
      scope = manager.scope();
      let receipt = manager.checkInReceipt(userId);
      if (!receipt) {
        receipt = { userId, businessDay: summary.businessDay, rulesVersion: summary.rulesVersion, key: requestId() };
        await manager.rememberCheckIn(receipt, scope.current);
      }
      if (!scope.current()) return;
      const result = await scope.client.post<{ granted: boolean; reward: string; businessDay: string; rulesVersion: string; checkInId: string; rewardEntryId: string }>('/engagement/check-ins',
        { businessDay: receipt.businessDay, rulesVersion: receipt.rulesVersion }, { headers: { 'Idempotency-Key': receipt.key }, signal: scope.signal });
      if (typeof result?.granted !== 'boolean' || result.reward !== (result.granted ? summary.tasks.find(task => task.kind === 'checkin')?.reward : '0') || result.businessDay !== receipt.businessDay ||
        result.rulesVersion !== receipt.rulesVersion || typeof result.checkInId !== 'string' || !/^[a-f0-9]{32}$/.test(result.checkInId) ||
        result.rewardEntryId !== result.checkInId) throw new Error();
      await manager.clearCheckIn(userId, receipt.key);
      if (scope.current() && focused.current && result.granted) setCheckInReward(result.reward);
    } catch (failure) {
      if (scope?.current() && focused.current) {
        if (failure instanceof ApiError && ['BUSINESS_DAY_CHANGED', 'POINTS_RULES_CHANGED'].includes(failure.code)) {
          const saved = manager.checkInReceipt(userId);
          try {
            if (saved) await manager.clearCheckIn(userId, saved.key);
            setMessage('日期或规则已更新，请刷新后重新签到');
          } catch { setMessage('本机签到状态尚未保存，请重试原操作'); }
        } else {
          if (failure instanceof ApiError && failure.code === 'IDEMPOTENCY_RESULT_UNAVAILABLE') {
            setUnavailableKey(manager.checkInReceipt(userId)?.key ?? '');
            setMessage('旧签到回执无法恢复，请查看完整积分流水。跨日后可保留旧记录并结束重试，再自行发起今天的签到');
          } else setMessage('签到结果尚未确认，请重试原操作或查看积分流水');
        }
      }
    } finally {
      writing.current = false;
      if (scope?.current() && focused.current) { setBusy(false); await reload(); }
    }
  };
  const saved = session.userId ? manager.checkInReceipt(session.userId) : undefined;
  const canEndOldCheckIn = !!(saved && saved.key === unavailableKey && summary && saved.businessDay < summary.businessDay);
  const endOldCheckIn = async () => {
    if (!canEndOldCheckIn || !saved || writing.current) return;
    const scope = manager.scope();
    await manager.archiveCheckIn(saved, scope.current);
    if (scope.current() && focused.current) {
      setUnavailableKey(''); setMessage('已保留旧签到记录。需要签到今天时，请再次点击签到');
    }
  };
  return { summary, error, message, busy, reload, checkIn, canEndOldCheckIn, endOldCheckIn,
    checkInReward, dismissCheckInReward: () => setCheckInReward(undefined),
    pending: !!(session.userId && manager.checkInReceipt(session.userId)) };
}
