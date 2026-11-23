import { useCallback, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { requestId } from '../auth/operations';
import { EngagementSummary, loadSummary } from './engagement';

export function useEngagement() {
  const { manager, state: session } = useSession();
  const [summary, setSummary] = useState<EngagementSummary>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0), writing = useRef(false), focused = useRef(false);
  const reload = useCallback(async () => {
    const version = ++sequence.current;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    try {
      const result = await loadSummary(scope.client, scope.signal);
      if (scope.current() && focused.current && sequence.current === version) { setSummary(result); setError(''); }
    } catch {
      if (scope.current() && focused.current && sequence.current === version) { setSummary(undefined); setError('积分和任务暂时无法读取，请重试'); }
    }
  }, [manager]);
  useFocusEffect(useCallback(() => {
    if (!session.userId) return;
    focused.current = true;
    setSummary(undefined); setError(''); setMessage(''); setBusy(false);
    reload();
    const timer = setInterval(() => { if (AppState.currentState === 'active') reload(); }, 10000);
    const listener = AppState.addEventListener('change', next => { if (next === 'active') reload(); });
    return () => { focused.current = false; sequence.current++; clearInterval(timer); listener.remove(); };
  }, [reload, session.userId]));

  const checkIn = async () => {
    if (writing.current || !summary || !session.userId) return;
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
      if (scope.current() && focused.current) setMessage(result.granted ? `已确认 ${result.businessDay} 签到，奖励 ${result.reward} 积分` : '当日已签到，未重复发放积分');
    } catch (failure) {
      if (scope?.current() && focused.current) {
        if (failure instanceof ApiError && ['BUSINESS_DAY_CHANGED', 'POINTS_RULES_CHANGED'].includes(failure.code)) {
          const saved = manager.checkInReceipt(userId);
          try {
            if (saved) await manager.clearCheckIn(userId, saved.key);
            setMessage('日期或规则已更新，请刷新后重新签到');
          } catch { setMessage('本机签到状态尚未保存，请重试原操作'); }
        } else setMessage('签到结果尚未确认，请重试原操作或查看积分流水');
      }
    } finally {
      writing.current = false;
      if (scope?.current() && focused.current) { setBusy(false); await reload(); }
    }
  };
  return { summary, error, message, busy, reload, checkIn,
    pending: !!(session.userId && manager.checkInReceipt(session.userId)) };
}
