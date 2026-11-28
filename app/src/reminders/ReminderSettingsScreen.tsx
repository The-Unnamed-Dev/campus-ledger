import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { Button, Feedback, Field, Page, Panel, ui } from '../components/AccountUI';
import { colors, spacing, typography } from '../theme/tokens';
import {
  notificationStatus, openNotificationSettings, requestNotificationPermission, sendTestNotification,
  type NotificationStatus,
} from './androidNotification';
import { useReminderGate } from './presentationGate';
import { useReminderAppActive } from './ReminderPresentation';
import { cacheReminderPreferences } from './reminderPreferences';
import {
  buildReminderPreferencesPayload, readReminderPreferences, saveReminderPreferences,
  type ReminderPreferences,
} from './reminderApi';

const notificationMessages: Record<NotificationStatus, string> = {
  ready: '系统通知已开启，默认静默显示在下拉通知栏。',
  permission_required: '系统通知权限未开启。',
  app_blocked: '系统已关闭青禾记账的通知。',
  channel_blocked: '系统已关闭「每日记账」通知类别。',
  unavailable: '当前设备无法读取 Android 通知状态。',
};

function ReminderSwitch({ label, value, onChange, disabled }: {
  label: string; value: boolean; onChange: (next: boolean) => void; disabled: boolean;
}) {
  return (
    <View style={styles.switchRow}>
      <Text style={styles.switchLabel}>{label}</Text>
      <Switch accessibilityLabel={label} accessibilityHint="切换此类提醒的接收偏好"
        value={value} onValueChange={onChange} disabled={disabled}
        trackColor={{ false: colors.borderHigh, true: colors.primaryLow }}
        thumbColor={value ? colors.primaryHigh : colors.textSecondary} />
    </View>
  );
}

function NotificationControls() {
  const active = useReminderAppActive();
  const [status, setStatus] = useState<NotificationStatus>();
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const refresh = useCallback(() => {
    notificationStatus().then(setStatus).catch(() => setStatus('unavailable'));
  }, []);
  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);

  async function run(action: () => Promise<void>, success?: string) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      await action();
      if (success) setFeedback({ text: success, error: false });
    } catch {
      setFeedback({ text: '通知操作失败，请检查系统通知设置后重试。', error: true });
    } finally {
      refresh();
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={styles.section}>
      <Feedback text={status ? notificationMessages[status] : '正在读取系统通知状态…'} />
      {status === 'permission_required' ? (
        <Button title="允许通知" secondary disabled={busy} onPress={() => run(requestNotificationPermission)} />
      ) : null}
      {status && status !== 'unavailable' ? (
        <Button title="系统通知设置" secondary disabled={busy} onPress={() => run(openNotificationSettings)} />
      ) : null}
      <Button title="发送测试通知" secondary disabled={busy || status !== 'ready'}
        onPress={() => run(sendTestNotification, '测试通知已发出，请下拉查看。')} />
      <Feedback text={feedback?.text} error={feedback?.error} />
    </View>
  );
}

export function ReminderSettingsScreen() {
  const focused = useIsFocused();
  useReminderGate('overlay', focused);
  const { manager, state } = useSession();
  const userId = state.status === 'authenticated' ? state.userId : undefined;
  const [preferences, setPreferences] = useState<ReminderPreferences>();
  const [customPercent, setCustomPercent] = useState('');
  const [leadDays, setLeadDays] = useState('3');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [success, setSuccess] = useState(false);
  // #103 之前的旧后端不返回 subscriptionLeadDays，也就不接受该字段写入。
  const [supportsLeadDays, setSupportsLeadDays] = useState(true);
  const running = useRef(false);

  const load = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    setLoading(true);
    setFeedback('');
    setConflict(false);
    try {
      const result = await readReminderPreferences(scope.client, scope.signal);
      if (!scope.current()) return;
      if (userId) cacheReminderPreferences(userId, result);
      setPreferences(result);
      setCustomPercent(result.customBudgetPercent?.toString() ?? '');
      // 旧服务（#103 之前）不返回 subscriptionLeadDays，此时取默认 3，而不是让整页读取失败；
      // 同时标记该字段不可写，保存时省略，避免旧版接口因多余字段返回 400。
      const hasLeadDays = result.subscriptionLeadDays !== undefined;
      setSupportsLeadDays(hasLeadDays);
      setLeadDays((result.subscriptionLeadDays ?? 3).toString());
    } catch {
      if (scope.current()) {
        setPreferences(undefined);
        setFeedback('暂时无法读取提醒设置，请重试。');
      }
    } finally {
      if (scope.current()) setLoading(false);
    }
  }, [manager, userId]);
  useEffect(() => { load(); }, [load]);

  const invalidPercent = customPercent !== '' && (!/^\d{1,5}$/.test(customPercent) ||
    Number(customPercent) < 1 || Number(customPercent) > 10000);
  const invalidLeadDays = !/^\d{1,2}$/.test(leadDays) || Number(leadDays) > 30;

  async function save() {
    if (!preferences || invalidPercent || invalidLeadDays || conflict || running.current) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    running.current = true;
    setSaving(true);
    setSuccess(false);
    setFeedback('');
    try {
      const payload = buildReminderPreferencesPayload(
        preferences, customPercent === '' ? null : Number(customPercent),
        Number(leadDays), supportsLeadDays,
      );
      const result = await saveReminderPreferences(scope.client, payload, scope.signal);
      if (!scope.current()) return;
      if (userId) cacheReminderPreferences(userId, result);
      setPreferences(result);
      setCustomPercent(result.customBudgetPercent?.toString() ?? '');
      setLeadDays((result.subscriptionLeadDays ?? 3).toString());
      setSuccess(true);
      setFeedback('提醒设置已保存。');
    } catch (error) {
      if (!scope.current()) return;
      const changed = error instanceof ApiError && error.code === 'REMINDER_PREFERENCE_CONFLICT';
      setConflict(changed);
      setFeedback(changed ? '提醒设置已在其他地方更新，请重新读取。' : '提醒设置尚未同步，请重试。');
    } finally {
      running.current = false;
      if (scope.current()) setSaving(false);
    }
  }

  function change(key: 'dailyLedgerEnabled' | 'budgetEnabled' | 'subscriptionEnabled' | 'plannedExpenseEnabled', value: boolean) {
    setFeedback('');
    setPreferences((current) => current && { ...current, [key]: value });
  }

  return (
    <Page>
      {loading ? <Feedback text="正在读取提醒设置…" /> : !preferences ? (
        <Panel>
          <Feedback text={feedback} error />
          <Button title="重试" secondary onPress={load} />
        </Panel>
      ) : (
        <>
          <Panel>
            <ReminderSwitch label="每日记账" value={preferences.dailyLedgerEnabled}
              disabled={saving} onChange={(value) => change('dailyLedgerEnabled', value)} />
            <NotificationControls />
          </Panel>
          <Panel>
            <ReminderSwitch label="预算预警" value={preferences.budgetEnabled}
              disabled={saving} onChange={(value) => change('budgetEnabled', value)} />
            <Text style={ui.caption}>用于周预算和月预算。预设阈值为 80% 和 100%。</Text>
            <Field label="自定义预算阈值（%）" value={customPercent} onChangeText={(value) => {
              setCustomPercent(value);
              setFeedback('');
            }} keyboardType="number-pad" maxLength={5} editable={!saving && preferences.budgetEnabled}
              placeholder="选填，例如 120" error={invalidPercent ? '请输入 1 到 10000 的整数，或留空。' : undefined} />
          </Panel>
          <Panel>
            <ReminderSwitch label="订阅续费" value={preferences.subscriptionEnabled}
              disabled={saving} onChange={(value) => change('subscriptionEnabled', value)} />
            <Field label="续费提前提醒（天）" value={leadDays} onChangeText={(value) => {
              setLeadDays(value);
              setFeedback('');
            }} keyboardType="number-pad" maxLength={2}
              editable={!saving && supportsLeadDays && preferences.subscriptionEnabled}
              placeholder="例如 3" error={invalidLeadDays ? '请输入 0 到 30 的整数。' : undefined} />
            <Text style={ui.caption}>
              {supportsLeadDays
                ? '单个订阅可以单独设置提前量，未设置时使用这里的值。'
                : '当前服务版本暂不支持设置提前量，将使用默认值。'}
            </Text>
            <ReminderSwitch label="计划支出" value={preferences.plannedExpenseEnabled}
              disabled={saving} onChange={(value) => change('plannedExpenseEnabled', value)} />
          </Panel>
          <Feedback text={feedback} error={!success && !!feedback} />
          {conflict ? <Button title="重新读取设置" secondary onPress={load} /> : null}
          <Button title="保存提醒设置" busy={saving} disabled={invalidPercent || invalidLeadDays || conflict}
            onPress={save} />
        </>
      )}
    </Page>
  );
}

const styles = StyleSheet.create({
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md, minHeight: 44 },
  switchLabel: { color: colors.text, fontSize: typography.body, flexShrink: 1 },
  section: { gap: spacing.sm },
});
