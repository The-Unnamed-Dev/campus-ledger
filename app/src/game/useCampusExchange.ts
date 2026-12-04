import { useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { requestId } from '../auth/operations';
import { exchangeCampusCoins, type CampusSnapshot } from './campus';

const refusal: Record<string, string> = {
  GAME_COINS_INSUFFICIENT: '青禾币余额不足，未扣币',
  GAME_EXCHANGE_LIMIT: '已超过本周剩余额度，未扣币',
  GAME_EXCHANGE_UNAVAILABLE: '积分兑换暂不可用，未扣币',
  IDEMPOTENCY_RESULT_UNAVAILABLE: '这笔兑换已处理，回执已到期。请核对校园余额和积分流水',
  IDEMPOTENCY_CONFLICT: '兑换请求与原操作不一致，请核对校园余额和积分流水',
};

export function useCampusExchange(refresh: () => Promise<unknown>, onCampus: (campus: CampusSnapshot) => void) {
  const { manager, state: session } = useSession();
  const writing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();
  const userId = session.userId;
  const pending = userId ? manager.campusExchangeReceipt(userId) : undefined;

  async function submit(points: number) {
    if (writing.current || !userId) return;
    writing.current = true;
    setBusy(true);
    setFeedback(undefined);
    let scope: ReturnType<typeof manager.scope> | undefined;
    try {
      scope = manager.scope();
      const saved = manager.campusExchangeReceipt(userId);
      const receipt = saved ?? { userId, points, key: requestId() };
      if (!saved) await manager.rememberCampusExchange(receipt, scope.current);
      if (!scope.current()) return;
      try {
        const awarded = await exchangeCampusCoins(scope.client, receipt.points, receipt.key, scope.signal);
        if (scope.current()) onCampus(awarded.campus);
        await manager.clearCampusExchange(userId, receipt.key);
        if (scope.current()) setFeedback({ text: `兑换成功，获得 ${awarded.points} 积分`, error: false });
      } catch (error) {
        if (!scope.current()) return;
        const message = error instanceof ApiError && Object.hasOwn(refusal, error.code) ? refusal[error.code] : undefined;
        if (!message) throw error;
        await manager.clearCampusExchange(userId, receipt.key);
        if (scope.current()) setFeedback({ text: message, error: true });
      }
      if (scope.current()) await refresh().catch(() => undefined);
    } catch {
      if (scope?.current()) {
        setFeedback({ text: manager.campusExchangeReceipt(userId)
          ? '兑换结果尚未确认，请重试原兑换或查看积分流水'
          : '暂时无法发起兑换，请重试', error: true });
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return { busy, feedback, pending, submit, clearFeedback: () => setFeedback(undefined) };
}
