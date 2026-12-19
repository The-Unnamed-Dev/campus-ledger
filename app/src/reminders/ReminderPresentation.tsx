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

interface LocalGroupDeferral {
  day: string;
  ids: Set<string>;
}

const deferralSyncKey = (group: ReminderGroup, day: string, id: string) => `${group}:${day}:${id}`;
const isValidationRejection = (failure: unknown) =>
  failure instanceof ApiError && failure.status === 400 && failure.code === 'VALIDATION_ERROR';

function filterDeferredGroups(
  groups: PendingReminderGroup[],
  deferrals: Map<ReminderGroup, LocalGroupDeferral>,
  day: string,
): PendingReminderGroup[] {
  const visible: PendingReminderGroup[] = [];
  for (const entry of groups) {
    const deferred = deferrals.get(entry.group);
    const items = deferred && deferred.day === day
      ? entry.items.filter((item) => !deferred.ids.has(item.id))
      : entry.items;
    if (items.length > 0) visible.push({ ...entry, items });
  }
  return visible;
}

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
  const mounted = useRef(true);
  const localDeferrals = useRef(new Map<ReminderGroup, LocalGroupDeferral>());
  const loadedDeferrals = useRef<Promise<void>>(undefined);
  const syncing = useRef(new Set<string>());
  const synced = useRef(new Set<string>());
  const stoppedSync = useRef(new Set<string>());
  const eligible = active && !blocked;
  const visible = eligible && selected !== undefined && !!firstEligibleGroup([selected], homeReady);

  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    if (selected && !visible) {
      setSelected(undefined);
      setError('');
      setReloadFailed(false);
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
    loadedDeferrals.current ??= readLocalDeferrals(userId).then((entries) => {
      const today = reminderBusinessDate();
      for (const [group, entry] of entries) {
        if (!entry || entry.day !== today) continue;
        const existing = localDeferrals.current.get(group);
        const ids = existing?.day === today ? new Set(existing.ids) : new Set<string>();
        for (const id of entry.ids) ids.add(id);
        if (ids.size > 0) localDeferrals.current.set(group, { day: today, ids });
      }
    });
    loadedDeferrals.current.then(async () => {
      if (!current || !scope.current()) return;
      const today = reminderBusinessDate();
      for (const [group, entry] of localDeferrals.current) {
        if (entry.day !== today) continue;
        const unsynced = Array.from(entry.ids).filter((id) => {
          const key = deferralSyncKey(group, entry.day, id);
          return !syncing.current.has(key) && !synced.current.has(key) && !stoppedSync.current.has(key);
        });
        if (unsynced.length === 0) continue;
        for (const id of unsynced) syncing.current.add(deferralSyncKey(group, entry.day, id));
        deferReminders(scope.client, group, entry.day, unsynced, scope.signal, (batch) => {
          if (!scope.current()) return;
          for (const id of batch) synced.current.add(deferralSyncKey(group, entry.day, id));
        })
          .catch((failure) => {
            if (!scope.current()) return;
            // 旧服务端拒绝 ids 时停止循环上报，保留当天本地屏蔽，绝不能去掉 ids 重发整组推迟。
            if (isValidationRejection(failure)) {
              for (const id of unsynced) {
                const key = deferralSyncKey(group, entry.day, id);
                if (!synced.current.has(key)) stoppedSync.current.add(key);
              }
            }
          })
          .finally(() => {
            for (const id of unsynced) syncing.current.delete(deferralSyncKey(group, entry.day, id));
          });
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
        setSelected(firstEligibleGroup(filterDeferredGroups(groups, localDeferrals.current, now), homeReady));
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
          await reload(true);
        } else {
          setError('确认尚未同步，请重试。');
        }
      }
    } finally {
      running.current = false;
      if (scope.current()) setBusy(undefined);
    }
  }

  async function reload(fromConfirm = false) {
    if (!fromConfirm) {
      if (running.current) return;
      running.current = true;
    }
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      running.current = false;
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
      setSelected(firstEligibleGroup(filterDeferredGroups(groups, localDeferrals.current, now), homeReady));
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
    if (!selected || running.current) return;
    running.current = true;
    setBusy('close');
    const snapshot = selected;
    const day = reminderBusinessDate();
    const ids = snapshot.items.map(({ id }) => id).filter((id) => id.length > 0);
    const existing = localDeferrals.current.get(snapshot.group);
    const merged = existing?.day === day ? new Set(existing.ids) : new Set<string>();
    for (const id of ids) merged.add(id);
    if (merged.size > 0) {
      localDeferrals.current.set(snapshot.group, { day, ids: merged });
      // Commit locally before dismissing, so a restart after the sheet closes
      // can restore the same-day deferral even with the server still offline.
      const saved = await recordLocalDeferral(userId, snapshot.group, day, Array.from(merged)).catch(() => undefined);
      if (!mounted.current) return;
      if (saved && saved.day === day) {
        const currentEntry = localDeferrals.current.get(snapshot.group);
        const reconciled = currentEntry?.day === day ? new Set(currentEntry.ids) : new Set<string>();
        for (const id of saved.ids) reconciled.add(id);
        localDeferrals.current.set(snapshot.group, { day, ids: reconciled });
      }
    }
    if (!mounted.current) return;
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
                <Button grow secondary title="取消" onPress={close} busy={busy === 'close'} disabled={busy === 'confirm'} />
                <Button grow title="重试读取" onPress={() => { reload(false); }} busy={busy === 'confirm'} disabled={busy === 'close'} />
              </>
            ) : (
              <>
                <Button grow secondary title="取消" onPress={close} busy={busy === 'close'} disabled={busy === 'confirm'} />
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
