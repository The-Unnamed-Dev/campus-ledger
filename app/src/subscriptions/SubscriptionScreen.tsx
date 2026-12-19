import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, type ScrollView, StyleSheet, Text, View } from 'react-native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { requestId } from '../auth/operations';
import { Button, Feedback, Field, Page, Panel, ui } from '../components/AccountUI';
import { ConfirmationSheet } from '../components/ConfirmationSheet';
import { ReminderDetailSheet } from '../reminders/ReminderDetailSheet';
import { DatePickerSheet } from '../screens/ledger/LedgerSheets';
import { type SettingsPalette, useSettingsAppearance } from '../theme/settingsAppearance';
import { radius, spacing, typography } from '../theme/tokens';
import {
  cancelSubscription, createSubscription, cycleLabel, listSubscriptions, nextCreateAnchor,
  releaseCreateAnchor, subscriptionCycles, updateSubscription,
  type CreateAnchor, type Subscription, type SubscriptionCycle, type SubscriptionDraft,
} from './subscriptionApi';
import { businessToday, DUE_SOON_DAYS, dueState, dueSummary } from './due';

const today = () => businessToday();

type Form = {
  name: string;
  amount: string;
  cycle: SubscriptionCycle;
  nextRenewalOn: string;
  leadDays: string;
  note: string;
};

type Editing = { mode: 'new' } | { mode: 'edit'; item: Subscription };

const emptyForm = (): Form => ({
  name: '', amount: '', cycle: 'monthly', nextRenewalOn: today(), leadDays: '', note: '',
});

function formOf(item: Subscription): Form {
  return {
    name: item.name, amount: item.amount, cycle: item.cycle, nextRenewalOn: item.nextRenewalOn,
    leadDays: item.leadDays === null ? '' : String(item.leadDays), note: item.note ?? '',
  };
}

const amountPattern = /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/;

function validate(form: Form): string | undefined {
  if (!form.name.trim() || form.name.trim().length > 60) return '名称需为 1 到 60 个字符。';
  if (!amountPattern.test(form.amount) || Number(form.amount) <= 0) return '金额需为大于 0 的两位小数。';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.nextRenewalOn)) return '请选择下次续费日。';
  if (form.leadDays !== '' && (!/^\d{1,2}$/.test(form.leadDays) || Number(form.leadDays) > 30)) {
    return '提前量需为 0 到 30 的整数，或留空使用默认值。';
  }
  if (form.note.length > 120) return '备注不能超过 120 个字符。';
  return undefined;
}

export function SubscriptionScreen() {
  const { appearance, palette } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(palette, appearance === 'light'), [palette, appearance]);
  const { manager } = useSession();
  const [items, setItems] = useState<Subscription[]>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [result, setResult] = useState<{ message: string; error: boolean }>();
  const [editing, setEditing] = useState<Editing>();
  const [form, setForm] = useState<Form>(emptyForm);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const stopOpener = useRef<ComponentRef<typeof Pressable>>(null);
  // A create request keeps its id across retries with identical content, so a lost
  // response cannot turn one registration into two subscriptions.
  const createId = useRef<CreateAnchor>({ id: requestId().slice(0, 32), signature: '' });
  const running = useRef(false);
  const page = useRef<ComponentRef<typeof ScrollView>>(null);
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const sequence = ++loadSequence.current;
    const current = () => scope.current() && sequence === loadSequence.current;
    setLoading(true);
    setLoadError('');
    try {
      const { items: rows } = await listSubscriptions(scope.client, scope.signal);
      if (!current()) return;
      setItems(rows);
    } catch {
      if (current()) setLoadError('暂时无法读取订阅，请重试。');
    } finally {
      if (current()) setLoading(false);
    }
  }, [manager]);
  useEffect(() => { load(); }, [load]);

  function openNew() {
    if (running.current) return;
    setResult(undefined);
    setForm(emptyForm());
    setFormError('');
    setEditing({ mode: 'new' });
  }

  function openEdit(item: Subscription) {
    if (running.current) return;
    setResult(undefined);
    setForm(formOf(item));
    setFormError('');
    setEditing({ mode: 'edit', item });
  }

  function closeForm() {
    if (running.current) return;
    setEditing(undefined);
    setFormError('');
  }

  function change(patch: Partial<Form>) {
    setForm((current) => ({ ...current, ...patch }));
    setFormError('');
  }

  async function save() {
    if (!editing || running.current) return;
    const invalid = validate(form);
    if (invalid) {
      setFormError(invalid);
      return;
    }
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const draft: SubscriptionDraft = {
      name: form.name.trim(),
      amount: form.amount,
      cycle: form.cycle,
      nextRenewalOn: form.nextRenewalOn,
      leadDays: form.leadDays === '' ? null : Number(form.leadDays),
      note: form.note.trim() === '' ? null : form.note.trim(),
    };
    running.current = true;
    setSaving(true);
    setFormError('');
    try {
      if (editing.mode === 'new') {
        const signature = JSON.stringify(draft);
        createId.current = nextCreateAnchor(createId.current, signature, () => requestId().slice(0, 32));
        await createSubscription(scope.client, createId.current.id, draft, scope.signal);
        // 本次登记已经落地，下一次登记是另一条订阅，必须换新 id；否则内容相同的
        // 独立登记会被服务端当成重放，界面关闭但列表里不会多出这一条。
        createId.current = releaseCreateAnchor(() => requestId().slice(0, 32));
      } else {
        await updateSubscription(
          scope.client, editing.item.id, { version: editing.item.version, ...draft }, scope.signal,
        );
      }
      if (!scope.current()) return;
      setEditing(undefined);
      await load();
    } catch (error) {
      if (!scope.current()) return;
      const code = error instanceof ApiError ? error.code : undefined;
      if (code === 'SUBSCRIPTION_VERSION_CONFLICT') {
        // 冲突后立即重读列表，让 item.version 更新到最新；用户重开时不会再带旧版本。
        setFormError('订阅已在其他地方更新，请关闭后重新打开再保存。');
        await load().catch(() => undefined);
      } else {
        setFormError(code === 'IDEMPOTENCY_CONFLICT'
          ? '这次提交与上次内容不同，请关闭后重新登记。'
          : '订阅尚未保存，请重试。');
      }
    } finally {
      running.current = false;
      if (scope.current()) setSaving(false);
    }
  }

  async function stop(item: Subscription) {
    if (running.current) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    closeForm();
    running.current = true;
    try {
      await cancelSubscription(scope.client, item.id, item.version, scope.signal);
      if (scope.current()) await load();
    } catch {
      if (scope.current()) setLoadError('停止提醒尚未同步，请重试。');
    } finally {
      running.current = false;
    }
  }

  async function resume(item: Subscription) {
    if (running.current) return;
    running.current = true;
    setSaving(true);
    setFormError('');
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      running.current = false;
      setSaving(false);
      return;
    }
    try {
      // 重新启用：服务端跳过已过去的期次，落在今天之后第一个未确认的续费日。
      await updateSubscription(scope.client, item.id, { version: item.version, enabled: true }, scope.signal);
      if (!scope.current()) return;
      setEditing(undefined);
      await load();
    } catch (error) {
      if (!scope.current()) return;
      const code = error instanceof ApiError ? error.code : undefined;
      if (code === 'SUBSCRIPTION_VERSION_CONFLICT') {
        setFormError('订阅已在其他地方更新，请关闭后重新打开再恢复。');
        await load().catch(() => undefined);
      } else {
        setFormError('恢复失败，请重试。');
      }
    } finally {
      running.current = false;
      if (scope.current()) setSaving(false);
    }
  }

  // 浮层当天关掉后不会再弹，这里兜住「我想知道哪个快到期了」这个诉求；
  // 已逾期与即将到期分开计数，避免把逾期项也算进「将在 N 天内到期」。
  const due = dueSummary(items ?? [], today());

  return (
    <Page solid scrollRef={page}>
      {loading && !items ? <Feedback text="正在读取订阅…" /> : null}
      <Feedback text={result?.message} error={result?.error} />
      {loadError ? <Feedback text={loadError} error /> : null}
      {loadError ? <Button title="重试" secondary solid onPress={() => { load().catch(() => undefined); }} /> : null}
      {items && items.length === 0 ? (
        <Panel solid>
          <Text style={styles.empty}>还没有登记订阅。登记后，到期前会在打开 App 时提醒你确认。</Text>
        </Panel>
      ) : null}
      {items && items.length > 0 && (due.dueSoon > 0 || due.overdue > 0) ? (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>
            {due.dueSoon > 0 ? `${due.dueSoon} 条订阅将在 ${DUE_SOON_DAYS} 天内到期` : ''}
            {due.dueSoon > 0 && due.overdue > 0 ? '，' : ''}
            {due.overdue > 0 ? `${due.overdue} 条订阅已逾期` : ''}
            。到期前会在打开 App 时提醒你确认。
          </Text>
        </View>
      ) : null}
      {items && items.length > 0 ? (
        <Panel solid>
          {items.map((item, index) => {
            const dueInfo = item.enabled ? dueState(item.nextRenewalOn, today()) : undefined;
            return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`${item.name}，每期 ${item.amount} 元，${cycleLabel(item.cycle)}，下次续费 ${item.nextRenewalOn}${dueInfo ? `，${dueInfo.label}` : ''}${item.enabled ? '' : '，已停止提醒'}`}
              accessibilityHint="打开订阅详情"
              onPress={() => openEdit(item)}
              style={[styles.row, index < items.length - 1 && styles.rowDivider]}
            >
              <View style={styles.rowMain}>
                <View style={styles.rowTitle}>
                  <Text style={[styles.rowName, !item.enabled && styles.rowNameOff]}>{item.name}</Text>
                  {dueInfo?.urgent ? (
                    <Text style={[styles.dueBadge, dueInfo.days < 0 && styles.dueBadgeLate]}>{dueInfo.label}</Text>
                  ) : null}
                </View>
                <Text style={styles.rowMeta}>
                  每期 ¥{item.amount} · {cycleLabel(item.cycle)} · 下次续费 {item.nextRenewalOn}
                  {dueInfo && !dueInfo.urgent ? ` （${dueInfo.label}）` : ''}
                </Text>
                <Text style={styles.rowMeta}>
                  {item.enabled
                    ? `提前 ${item.leadDays ?? '默认'} 天提醒`
                    : '已停止提醒'}
                  {item.note ? ` · ${item.note}` : ''}
                </Text>
              </View>
              <Text style={styles.rowArrow}>›</Text>
            </Pressable>
            );
          })}
        </Panel>
      ) : null}
      {!loading && items ? <Button title="登记订阅" solid onPress={openNew} /> : null}
      {loading && items ? <Feedback text="正在刷新订阅…" /> : null}

      <ReminderDetailSheet
        visible={editing !== undefined}
        title={editing?.mode === 'edit' ? '订阅详情' : '登记订阅'}
        target={editing?.mode === 'edit' ? { kind: 'subscription', item: editing.item } : undefined}
        running={running}
        saving={saving}
        onClose={closeForm}
        onResult={(removedId, message) => {
          setEditing(undefined);
          setResult({ message, error: !removedId });
          if (removedId) setItems(rows => rows?.filter(row => row.id !== removedId));
          else page.current?.scrollTo({ y: 0, animated: false });
          load();
        }}
        footer={(
          <View style={styles.footer}>
            {editing?.mode === 'edit' ? (editing.item.enabled ? (
              <Button title="停止提醒" secondary grow disabled={saving} ref={stopOpener}
                onPress={() => setConfirmStop(true)} />
            ) : (
              <Button title="恢复提醒" secondary grow busy={saving}
                onPress={() => { resume(editing.item); }} />
            )) : null}
            <Button title="保存" grow busy={saving} onPress={() => { save(); }} />
          </View>
        )}
      >
        <Field label="名称" value={form.name} onChangeText={(value) => change({ name: value })}
          maxLength={60} editable={!saving} placeholder="例如 视频会员" />
        <Field label="每期金额（元）" value={form.amount} onChangeText={(value) => change({ amount: value })}
          keyboardType="decimal-pad" maxLength={13} editable={!saving} placeholder="例如 25.00" />
        <Text style={[ui.caption, { color: palette.textSecondary }]}>续费周期</Text>
        <View style={styles.cycles}>
          {subscriptionCycles.map(({ value, label }) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityState={{ selected: form.cycle === value, disabled: saving }}
              accessibilityLabel={label}
              accessibilityHint="选择该续费周期"
              disabled={saving}
              onPress={() => change({ cycle: value })}
              style={[styles.cycle, form.cycle === value && styles.cycleOn]}
            >
              <Text style={[styles.cycleText, form.cycle === value && styles.cycleTextOn]}>{label}</Text>
            </Pressable>
          ))}
        </View>
        <Field label="下次续费日" value={form.nextRenewalOn} editable={false} />
        <Button title="选择日期" secondary disabled={saving} onPress={() => setPicking(true)} />
        <Field label="提前提醒（天）" value={form.leadDays} onChangeText={(value) => change({ leadDays: value })}
          keyboardType="number-pad" maxLength={2} editable={!saving} placeholder="留空使用提醒设置中的默认值" />
        <Field label="备注（选填）" value={form.note} onChangeText={(value) => change({ note: value })}
          maxLength={120} editable={!saving} placeholder="例如 家庭版" />
        <Feedback text={formError} error />
      </ReminderDetailSheet>
      {confirmStop && editing?.mode === 'edit' ? <ConfirmationSheet title="停止提醒"
        message={`停止「${editing.item.name}」的续费提醒？已确认的历史仍会保留。`} confirmLabel="停止提醒" danger
        returnFocus={stopOpener} onCancel={() => setConfirmStop(false)} onConfirm={() => {
          setConfirmStop(false);
          stop(editing.item);
        }} /> : null}

      <DatePickerSheet
        visible={picking}
        title="下次续费日"
        value={form.nextRenewalOn}
        max="2099-12-31"
        onPick={(date) => { if (date) change({ nextRenewalOn: date }); }}
        onClose={() => setPicking(false)}
      />
    </Page>
  );
}

const createStyles = (palette: SettingsPalette, light: boolean) => StyleSheet.create({
  empty: { color: palette.textSecondary, fontSize: typography.body, lineHeight: 22 },
  notice: {
    backgroundColor: palette.primaryLow, borderRadius: radius.sm, paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  noticeText: { color: palette.onPrimary, fontSize: typography.small, lineHeight: 18 },
  rowTitle: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  dueBadge: {
    color: palette.onPrimary, fontSize: typography.small, fontWeight: '600',
    backgroundColor: palette.primaryLow, borderRadius: radius.sm, paddingHorizontal: 6, paddingVertical: 1,
  },
  dueBadgeLate: light
    ? { backgroundColor: palette.dangerTint, color: palette.danger }
    : { backgroundColor: palette.dangerLow, color: palette.text },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.md, minHeight: 64 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.borderHigh },
  rowMain: { flex: 1, gap: 4 },
  rowName: { color: palette.text, fontSize: typography.body, fontWeight: '600' },
  rowNameOff: { color: palette.textSecondary, textDecorationLine: 'line-through' },
  rowMeta: { color: palette.textSecondary, fontSize: typography.small },
  rowArrow: { color: palette.textSecondary, fontSize: 22 },
  cycles: { flexDirection: 'row', gap: spacing.sm },
  cycle: {
    flex: 1, alignItems: 'center', paddingVertical: spacing.sm, borderRadius: radius.sm,
    borderWidth: 1, borderColor: palette.borderHigh,
  },
  cycleOn: { borderColor: palette.primaryHigh, backgroundColor: palette.primaryLow },
  cycleText: { color: palette.textSecondary, fontSize: typography.small },
  cycleTextOn: { color: palette.onPrimary, fontWeight: '600' },
  footer: { flexDirection: 'row', gap: spacing.sm },
});
