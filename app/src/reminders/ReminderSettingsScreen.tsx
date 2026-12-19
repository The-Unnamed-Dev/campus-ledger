import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { isProductionEnv } from '../api/config';
import { useSession } from '../auth/context';
import { Button, Feedback, Field, Page, Panel, ui } from '../components/AccountUI';
import { spacing, typography } from '../theme/tokens';
import { useSettingsAppearance } from '../theme/settingsAppearance';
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
  const { palette } = useSettingsAppearance();
  return (
    <View style={styles.switchRow}>
      <Text style={[styles.switchLabel, { color: palette.text }]}>{label}</Text>
      <Switch accessibilityLabel={label} accessibilityHint="切换此类提醒的接收偏好"
        value={value} onValueChange={onChange} disabled={disabled}
        trackColor={{ false: palette.borderHigh, true: palette.primaryLow }}
        thumbColor={value ? palette.primaryHigh : palette.textSecondary} />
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
      {__DEV__ && !isProductionEnv() ? (
        <Button title="发送测试通知" secondary disabled={busy || status !== 'ready'}
          onPress={() => run(sendTestNotification, '测试通知已发出，请下拉查看。')} />
      ) : null}
      <Feedback text={feedback?.text} error={feedback?.error} />
    </View>
  );
}

export function ReminderSettingsScreen() {
  const { palette } = useSettingsAppearance();
  const caption = [ui.caption, { color: palette.textSecondary }];
  const focused = useIsFocused();
  useReminderGate('overlay', focused);
  const { manager, state } = useSession();
  const userId = state.status === 'authenticated' ? state.userId : undefined;
  const [preferences, setPreferences] = useState<ReminderPreferences>();
  const [customPercent, setCustomPercent] = useState('');
  // #103 的订阅提前量必填（0～30，服务端默认 3）；#104 的计划支出提前量可留空，表示用内置默认。
  const [subscriptionLeadDays, setSubscriptionLeadDays] = useState('3');
  const [plannedLeadDays, setPlannedLeadDays] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [success, setSuccess] = useState(false);
  // 旧后端不返回对应字段，也就不接受该字段写入；分别按响应是否包含来判定。
  const [supportsSubscriptionLead, setSupportsSubscriptionLead] = useState(true);
  const [supportsPlannedLead, setSupportsPlannedLead] = useState(true);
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
      // 旧服务（#103 之前）不返回 subscriptionLeadDays：取默认 3，并标记该字段不可写。
      const hasSubscriptionLead = result.subscriptionLeadDays !== undefined;
      setSupportsSubscriptionLead(hasSubscriptionLead);
      setSubscriptionLeadDays((result.subscriptionLeadDays ?? 3).toString());
      // 旧服务（#104 之前）不返回 plannedExpenseLeadDays：留空展示，并标记不可写。
      const hasPlannedLead = result.plannedExpenseLeadDays !== undefined;
      setSupportsPlannedLead(hasPlannedLead);
      setPlannedLeadDays(result.plannedExpenseLeadDays == null ? '' : String(result.plannedExpenseLeadDays));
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
  const invalidSubscriptionLead = !/^\d{1,2}$/.test(subscriptionLeadDays) || Number(subscriptionLeadDays) > 30;
  const invalidPlannedLead = plannedLeadDays !== '' &&
    (!/^\d{1,2}$/.test(plannedLeadDays) || Number(plannedLeadDays) > 30);
  const invalidLeadDays = invalidSubscriptionLead || invalidPlannedLead;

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
    const payload = buildReminderPreferencesPayload(preferences, {
      customBudgetPercent: customPercent === '' ? null : Number(customPercent),
      // undefined 表示旧后端不认识该字段，保存时省略；留空则显式回到内置默认（null）。
      subscriptionLeadDays: supportsSubscriptionLead ? Number(subscriptionLeadDays) : undefined,
      // 留空表示不改这一项（省略字段，服务端保留当前值）；填了才提交。
      plannedExpenseLeadDays: !supportsPlannedLead || plannedLeadDays === ''
        ? undefined : Number(plannedLeadDays),
    });
    try {
      const result = await saveReminderPreferences(scope.client, payload, scope.signal);
      if (!scope.current()) return;
      if (userId) cacheReminderPreferences(userId, result);
      setPreferences(result);
      setCustomPercent(result.customBudgetPercent?.toString() ?? '');
      setSubscriptionLeadDays((result.subscriptionLeadDays ?? 3).toString());
      setPlannedLeadDays(result.plannedExpenseLeadDays == null ? '' : String(result.plannedExpenseLeadDays));
      setSuccess(true);
      setFeedback('提醒设置已保存。');
    } catch (error) {
      if (!scope.current()) return;
      // Spec 13 §6.7：旧服务可能整体拒绝带新字段的请求。收到校验错误时不能静默丢弃
      // 提前量再报「已保存」，必须重读偏好并按当前能力呈现结果。
      const rejectedPlannedLead = error instanceof ApiError && error.code === 'VALIDATION_ERROR'
        && payload.plannedExpenseLeadDays !== undefined;
      if (rejectedPlannedLead) {
        setSupportsPlannedLead(false);
        setSuccess(false);
        await load();
        if (!scope.current()) return;
        setFeedback('当前服务版本不接受计划支出提前量，已按现有设置重新读取。');
        return;
      }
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
            <Text style={caption}>用于周预算和月预算。预设阈值为 80% 和 100%。</Text>
            <Field label="预算用掉多少 % 时提醒" value={customPercent} onChangeText={(value) => {
              setCustomPercent(value);
              setFeedback('');
            }} keyboardType="number-pad" maxLength={5} editable={!saving && preferences.budgetEnabled}
              placeholder="选填，例如 80" hint="不是预算金额"
              error={invalidPercent ? '请输入 1 到 10000 的整数，或留空。' : undefined} />
            <Text style={caption}>
              填 80 表示花掉预算的 80% 时提醒；预算金额在首页预算卡「调整预算」里修改。
            </Text>
          </Panel>
          <Panel>
            <ReminderSwitch label="订阅续费" value={preferences.subscriptionEnabled}
              disabled={saving} onChange={(value) => change('subscriptionEnabled', value)} />
            <Field label="续费提前提醒（天）" value={subscriptionLeadDays} onChangeText={(value) => {
              setSubscriptionLeadDays(value);
              setFeedback('');
            }} keyboardType="number-pad" maxLength={2}
              editable={!saving && supportsSubscriptionLead && preferences.subscriptionEnabled}
              placeholder="例如 3"
              error={invalidSubscriptionLead ? '请输入 0 到 30 的整数。' : undefined} />
            <Text style={caption}>
              {supportsSubscriptionLead
                ? '单个订阅可以单独设置提前量，未设置时使用这里的值。'
                : '当前服务版本暂不支持设置提前量，将使用默认值。'}
            </Text>
            <ReminderSwitch label="计划支出" value={preferences.plannedExpenseEnabled}
              disabled={saving} onChange={(value) => change('plannedExpenseEnabled', value)} />
            <Field label="计划支出提前提醒（天）" value={plannedLeadDays} onChangeText={(value) => {
              setPlannedLeadDays(value);
              setFeedback('');
            }} keyboardType="number-pad" maxLength={2}
              editable={!saving && supportsPlannedLead && preferences.plannedExpenseEnabled}
              placeholder="留空表示不修改"
              error={invalidPlannedLead ? '请输入 0 到 30 的整数，或留空。' : undefined} />
            <Text style={caption}>
              {supportsPlannedLead
                ? '到期当天一定提醒；提前量决定提前多少天进入待确认列表。留空表示保留当前值。'
                : '当前服务版本暂不支持设置提前量，将使用默认值。'}
            </Text>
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
  switchLabel: { fontSize: typography.body, flexShrink: 1 },
  section: { gap: spacing.sm },
});
