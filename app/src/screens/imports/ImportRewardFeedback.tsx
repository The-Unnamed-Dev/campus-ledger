import { useEffect, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import { useSession } from '../../auth/context';
import type { SessionManager } from '../../auth/session';
import { Button, Feedback, ui } from '../../components/AccountUI';
import { type ImportReward, loadImportReward } from '../../engagement/engagement';
import { useSettingsAppearance } from '../../theme/settingsAppearance';

export function ImportRewardFeedback({ batchId }: { batchId: string }) {
  const { manager, state } = useSession();
  if (state.status !== 'authenticated' || !state.userId) return null;
  return <BatchReward key={`${state.userId}:${batchId}`} batchId={batchId} manager={manager} userId={state.userId} />;
}

function BatchReward({ batchId, manager, userId }: { batchId: string; manager: SessionManager; userId: string }) {
  const { palette } = useSettingsAppearance();
  const [result, setResult] = useState<ImportReward>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true, running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const load = async () => {
      if (!live || running || AppState.currentState !== 'active') return;
      running = true; setBusy(true); setError(false);
      let scope: ReturnType<SessionManager['scope']> | undefined;
      const abort = () => controller.abort();
      try {
        scope = manager.scope();
        scope.signal.addEventListener('abort', abort, { once: true });
        if (scope.signal.aborted || !scope.current() || manager.snapshot().userId !== userId) return;
        const value = await loadImportReward(scope.client, batchId, controller.signal);
        if (!live || !scope.current() || controller.signal.aborted) return;
        setResult(value);
        // Schedule after completion: a slow response never competes with a new poll.
        if (value.state === 'pending') timer = setTimeout(load, 3000);
      } catch {
        if (live && (!scope || scope.current()) && !controller.signal.aborted) { setResult(undefined); setError(true); }
      } finally {
        scope?.signal.removeEventListener('abort', abort);
        running = false;
        if (live) setBusy(false);
      }
    };
    load();
    const listener = AppState.addEventListener('change', state => {
      clearTimeout(timer);
      if (state === 'active') load();
    });
    return () => { live = false; clearTimeout(timer); controller.abort(); listener.remove(); };
  }, [batchId, manager, userId, attempt]);

  const message = error ? '暂时无法核对本批次任务奖励，请重试。入账结果不受影响'
    : !result ? '正在核对本批次任务奖励'
      : result.state === 'pending' ? '本批次导入任务奖励处理中，请稍候'
        : result.state === 'granted' ? `任务完成 · +${result.reward} 积分`
          : result.state === 'not_granted' ? '当日导入任务奖励归属其他批次，本批次没有新增任务奖励'
            : '本批次缺少可核对的奖励记录，请稍后重试或查看积分流水';
  return <View>
    <Text accessibilityRole="header" style={[ui.heading, { color: palette.text }]}>本批次任务奖励</Text>
    {result?.businessDay ? <Text style={[ui.caption, { color: palette.textSecondary }]}>所属业务日 {result.businessDay}</Text> : null}
    <Feedback text={message} error={error || result?.state === 'unavailable'} />
    {error || result?.state === 'unavailable' ? <Button title="重试核对任务奖励" secondary disabled={busy} onPress={() => setAttempt(value => value + 1)} /> : null}
  </View>;
}
