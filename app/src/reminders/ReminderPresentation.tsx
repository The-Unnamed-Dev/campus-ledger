import { PropsWithChildren, useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { API_BASE_URL } from '../api/config';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { Button, Feedback } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { SettingsAppearanceProvider, useSettingsAppearance } from '../theme/settingsAppearance';
import { radius, spacing, typography } from '../theme/tokens';
import { ReminderGateContext, type ReminderGate } from './presentationGate';
import { evaluatePlannedExpenseReminders } from '../planned-expenses/plannedExpenseApi';
import { readLocalDeferrals, recordLocalDeferral } from './localDeferrals';
import { startDailyReminder } from './dailyReminderScheduler';
import { loadReminderPreferences } from './reminderPreferences';
import {
  confirmReminders, deferReminders, evaluateBudgetAlerts, evaluateSubscriptionReminders, firstEligibleGroup,
  listPendingReminders, reminderBusinessDate, reminderGroupTitles, type PendingReminderGroup, type ReminderGroup,
} from './reminderApi';

export function useReminderAppActive() {
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    setActive(AppState.currentState === 'active');
    return () => subscription.remove();
  }, []);
  return active;
}

export function ReminderPresentation({ children }: PropsWithChildren) {
  const { state } = useSession();
  const [gates, setGates] = useState({ home: 0, overlay: 0 });
  const register = useCallback((gate: ReminderGate) => {
    setGates((previous) => ({ ...previous, [gate]: previous[gate] + 1 }));
    return () => setGates((previous) => ({ ...previous, [gate]: previous[gate] - 1 }));
  }, []);
  return (
    <ReminderGateContext.Provider value={register}>
      {children}
      {state.status === 'authenticated' && state.userId ? (
        <>
          <DailyReminderHost key={`daily-${state.userId}`} userId={state.userId} />
          <SettingsAppearanceProvider>
            <ReminderHost key={state.userId} userId={state.userId} homeReady={gates.home > 0} blocked={gates.overlay > 0} />
          </SettingsAppearanceProvider>
        </>
      ) : null}
    </ReminderGateContext.Provider>
  );
}

/**
 * #102 每日记账的进程内调度：随登录账号挂载，保持 App 存活时按 5 分钟区间判断。
 * 不渲染任何界面；账号变化或登出时由清理函数停止。
 */
function DailyReminderHost({ userId }: { userId: string }) {
  const { manager } = useSession();
  const active = useReminderAppActive();
  useEffect(() => {
    if (!active) return;
    loadReminderPreferences(manager, userId).catch(() => undefined);
  }, [active, manager, userId]);
  useEffect(() => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    return startDailyReminder({ userId, manager, baseUrl: API_BASE_URL, token: scope.token });
  }, [userId, manager]);
  return null;
}

type Operation = 'confirm' | 'close';

function ReminderHost({ userId, homeReady, blocked }: { userId: string; homeReady: boolean; blocked: boolean }) {
  const { manager } = useSession();
  const { palette } = useSettingsAppearance();
  const active = useReminderAppActive();
  const [selected, setSelected] = useState<PendingReminderGroup>();
  const [busy, setBusy] = useState<Operation>();
  const [error, setError] = useState('');
  // 快照失效（确认收到 404）后重读队列失败时置真：浮层保留，只提供「重试读取」。
  const [reloadFailed, setReloadFailed] = useState(false);
  const running = useRef(false);
  const localDays = useRef(new Map<ReminderGroup, string>());
  const loadedDays = useRef<Promise<void>>(undefined);
  const syncing = useRef(new Set<string>());
  const synced = useRef(new Set<string>());
  const eligible = active && !blocked;
  const visible = eligible && selected !== undefined && !!firstEligibleGroup([selected], homeReady);

  useEffect(() => {
    if (selected && !visible) {
      setSelected(undefined);
      setError('');
    }
  }, [visible, selected]);

  useEffect(() => {
    if (!eligible || selected || busy) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    let current = true;
    loadedDays.current ??= readLocalDeferrals(userId).then((days) => {
      for (const [group, day] of days) {
        if (day && day === reminderBusinessDate() && !localDays.current.has(group)) localDays.current.set(group, day);
      }
    });
    loadedDays.current.then(async () => {
      if (!current || !scope.current()) return;
      const today = reminderBusinessDate();
      for (const [group, day] of localDays.current) {
        const key = `${group}:${day}`;
        if (day !== today || syncing.current.has(key) || synced.current.has(key)) continue;
        syncing.current.add(key);
        deferReminders(scope.client, group, day, scope.signal)
          .then(() => { synced.current.add(key); })
          .catch(() => { /* Leave the local dismissal in place and retry at the next presentation. */ })
          .finally(() => { syncing.current.delete(key); });
      }
      // #102 / #104：生成预警不依赖首页是否已就绪，但预算类只在首页可展示时才补。
      if (homeReady) {
        await evaluateBudgetAlerts(scope.client, scope.signal).catch(() => undefined);
        if (!current || !scope.current()) return;
      }
      // #103：续费提醒与首页无关，前台恢复即按当前订阅与提前量生成。
      await evaluateSubscriptionReminders(scope.client, scope.signal).catch(() => undefined);
      if (!current || !scope.current()) return;
      // 计划支出与订阅一样，前台恢复即评估；服务端按期次去重，可安全重复调用。
      await evaluatePlannedExpenseReminders(scope.client, scope.signal).catch(() => undefined);
      if (!current || !scope.current()) return;
      const { groups } = await listPendingReminders(scope.client, scope.signal);
      if (current && scope.current()) {
        const now = reminderBusinessDate();
        setSelected(firstEligibleGroup(groups.filter(({ group }) => localDays.current.get(group) !== now), homeReady));
      }
    }).catch(() => { /* Retry when the app next becomes eligible. */ });
    return () => { current = false; };
  }, [eligible, homeReady, selected, busy, manager, userId]);

  async function confirm() {
    if (!selected || !visible || running.current) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    running.current = true;
    setBusy('confirm');
    setError('');
    setReloadFailed(false);
    try {
      await confirmReminders(scope.client, selected, scope.signal);
      if (scope.current()) setSelected(undefined);
    } catch (failure) {
      if (scope.current()) {
        // 快照失效（事件被撤回或替换、混合版本返回 404）：主动重读队列，让用户基于
        // 最新内容再确认；重读失败则保留浮层并给出重试入口，而不是静默消失。
        if (failure instanceof ApiError && failure.status === 404) {
          await reload();
        } else {
          setError('确认尚未同步，请重试。');
        }
      }
    } finally {
      running.current = false;
      if (scope.current()) setBusy(undefined);
    }
  }

  async function reload() {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    setBusy('confirm');
    setError('');
    try {
      if (homeReady) await evaluateBudgetAlerts(scope.client, scope.signal).catch(() => undefined);
      await evaluateSubscriptionReminders(scope.client, scope.signal).catch(() => undefined);
      await evaluatePlannedExpenseReminders(scope.client, scope.signal).catch(() => undefined);
      const { groups } = await listPendingReminders(scope.client, scope.signal);
      if (!scope.current()) return;
      const now = reminderBusinessDate();
      setReloadFailed(false);
      // 重读成功：用最新快照替换当前浮层，让用户重新确认；无剩余条目则浮层消失。
      setSelected(firstEligibleGroup(groups.filter(({ group }) => localDays.current.get(group) !== now), homeReady));
    } catch {
      if (scope.current()) {
        setReloadFailed(true);
        setError('队列刷新失败，请重试读取。');
      }
    } finally {
      running.current = false;
      if (scope.current()) setBusy(undefined);
    }
  }

  if (!visible || !selected) return null;
  const close = async () => {
    if (running.current) return;
    running.current = true;
    setBusy('close');
    const day = reminderBusinessDate();
    localDays.current.set(selected.group, day);
    // Commit locally before dismissing, so a restart after the sheet closes
    // can restore the same-day deferral even with the server still offline.
    await recordLocalDeferral(userId, selected.group, day).catch(() => undefined);
    setError('');
    setReloadFailed(false);
    setSelected(undefined);
    running.current = false;
    setBusy(undefined);
  };
  return (
    <Sheet
      visible
      title={reminderGroupTitles[selected.group]}
      onClose={close}
      closable={!busy}
      blocksReminders={false}
      footer={
        <View style={styles.footer}>
          <Feedback text={error} error />
          <View style={styles.actions}>
            {reloadFailed ? (
              <>
                <Button grow secondary title="关闭" onPress={close} busy={busy === 'close'} />
                <Button grow title="重试读取" onPress={reload} busy={busy === 'confirm'} />
              </>
            ) : (
              <>
                <Button grow secondary title="关闭" onPress={close} busy={busy === 'close'} disabled={busy === 'confirm'} />
                <Button grow title="确认" onPress={confirm} busy={busy === 'confirm'} disabled={busy === 'close'} />
              </>
            )}
          </View>
        </View>
      }
    >
      <View style={styles.list}>
        {selected.items.map((item) => (
          <View key={item.id} style={[styles.item, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[styles.title, { color: palette.text }]}>{item.title}</Text>
            <Text style={[styles.detail, { color: palette.textSecondary }]}>{item.detail}</Text>
          </View>
        ))}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.sm },
  item: {
    borderWidth: 1,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: spacing.xs,
  },
  title: { fontSize: typography.body, fontWeight: '700' },
  detail: { fontSize: typography.caption },
  footer: { gap: spacing.sm },
  actions: { flexDirection: 'row', gap: spacing.sm },
});
