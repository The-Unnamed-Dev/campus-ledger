import { useEffect, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import { useSession } from '../../auth/context';
import type { SessionManager } from '../../auth/session';
import { Button, Feedback, ui } from '../../components/AccountUI';
import { type ImportReward, loadImportReward } from '../../engagement/engagement';
import { TaskRewardSheet } from '../../engagement/TaskRewardSheet';
import { useSettingsAppearance } from '../../theme/settingsAppearance';

export function ImportRewardFeedback({ batchId }: { batchId: string }) {
  const { manager, state } = useSession();
  if (state.status !== 'authenticated' || !state.userId) return null;
  return <BatchReward key={`${state.userId}:${batchId}`} batchId={batchId} manager={manager} userId={state.userId} />;
}

function BatchReward({ batchId, manager, userId }: { batchId: string; manager: SessionManager; userId: string }) {
  const { palette } = useSettingsAppearance();
  const [result, setResult] = useState<ImportReward>();
  const [dismissedReward, setDismissedReward] = useState<string>();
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

  if (!error && (!result || result.state === 'pending' || result.state === 'not_granted')) return null;
  if (!error && result?.state === 'granted' && result.reward && result.rewardEntryId) {
    const { reward, rewardEntryId } = result;
    if (dismissedReward === rewardEntryId) return null;
    return <TaskRewardSheet points={reward} onClose={() => setDismissedReward(rewardEntryId)} />;
  }

  const message = error ? '暂时无法确认导入奖励，请重试。'
    : '暂时查不到这次的积分记录。请重试或查看积分明细。';
  return <View>
    <Text accessibilityRole="header" style={[ui.heading, { color: palette.text }]}>导入奖励</Text>
    <Feedback text={message} error={error || result?.state === 'unavailable'} />
    {error || result?.state === 'unavailable' ? <Button title="重试查询积分" secondary disabled={busy} onPress={() => setAttempt(value => value + 1)} /> : null}
  </View>;
}
