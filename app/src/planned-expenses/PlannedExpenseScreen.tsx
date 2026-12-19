import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, type ScrollView, StyleSheet, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { Button, Feedback, Field, Page, Panel } from '../components/AccountUI';
import { ReminderDetailSheet } from '../reminders/ReminderDetailSheet';
import { DatePickerSheet } from '../screens/ledger/LedgerSheets';
import { type SettingsPalette, useSettingsAppearance } from '../theme/settingsAppearance';
import { radius, spacing, typography } from '../theme/tokens';
import {
  cancelPlannedExpense, convertPlannedExpense, createPlannedExpense, listPlannedExpenses,
  newPlannedExpenseId, plannedBusinessToday, plannedDueLabel, plannedExpenseActions, plannedStatusLabel,
  updatePlannedExpense, type PlannedExpense,
} from './plannedExpenseApi';

interface FormState {
  id: string;
  name: string;
  amount: string;
  plannedOn: string;
  note: string;
}

const AMOUNT_PATTERN = /^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,2})?$/;
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function emptyForm(today: string): FormState {
  return { id: newPlannedExpenseId(), name: '', amount: '', plannedOn: today, note: '' };
}

function formOf(item: PlannedExpense): FormState {
  return {
    id: item.id, name: item.name, amount: item.amount,
    plannedOn: item.plannedOn, note: item.note ?? '',
  };
}

function validate(form: FormState): string | undefined {
  const name = form.name.trim();
  if (!name || [...name].length > 60) return '名称需为 1 到 60 个字符。';
  if (!AMOUNT_PATTERN.test(form.amount) || Number(form.amount) <= 0) return '金额需为大于 0 的两位小数。';
  if (!DATE_PATTERN.test(form.plannedOn)) return '日期格式应为 YYYY-MM-DD。';
  const parsed = Date.parse(`${form.plannedOn}T00:00:00.000Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== form.plannedOn) {
    return '请填写有效日期，例如 2026-11-28。';
  }
  if ([...form.note.trim()].length > 120) return '备注最多 120 个字符。';
  return undefined;
}

export function PlannedExpenseScreen() {
  const { palette } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(palette), [palette]);
  const { manager } = useSession();
  const focused = useIsFocused();
  const [items, setItems] = useState<PlannedExpense[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sheet, setSheet] = useState<
    { mode: 'create'; form: FormState } | { mode: 'edit'; form: FormState; item: PlannedExpense }
  >();
  const [formError, setFormError] = useState('');
  const [pickingDate, setPickingDate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [removeError, setRemoveError] = useState('');
  const running = useRef(false);
  const page = useRef<ComponentRef<typeof ScrollView>>(null);
  const loadSequence = useRef(0);
  const today = plannedBusinessToday();

  const load = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const sequence = ++loadSequence.current;
    const current = () => scope.current() && sequence === loadSequence.current;
    setLoading(true);
    setError('');
    try {
      const { items: rows } = await listPlannedExpenses(scope.client, scope.signal);
      if (!current()) return;
      setItems(rows);
    } catch {
      if (current()) setError('暂时无法读取计划支出，请稍后重试。');
    } finally {
      if (current()) setLoading(false);
    }
  }, [manager]);

  useEffect(() => {
    if (!focused) return undefined;
    load().catch(() => undefined);
    return undefined;
  }, [focused, load]);

  function openCreate() {
    if (running.current) return;
    setRemoveError('');
    setPickingDate(false);
    setFormError('');
    setNotice('');
    setSheet({ mode: 'create', form: emptyForm(today) });
  }

  function openEdit(item: PlannedExpense) {
    if (running.current) return;
    setRemoveError('');
    setPickingDate(false);
    setFormError('');
    setNotice('');
    setSheet({ mode: 'edit', form: formOf(item), item });
  }

  async function submit() {
    if (!sheet || running.current) return;
    const invalid = validate(sheet.form);
    if (invalid) {
      setFormError(invalid);
      return;
    }
    running.current = true;
    setSaving(true);
    setFormError('');
    const scope = manager.scope();
    const payload = {
      name: sheet.form.name.trim(),
      amount: sheet.form.amount,
      plannedOn: sheet.form.plannedOn,
      note: sheet.form.note.trim() || null,
    };
    try {
      if (sheet.mode === 'create') {
        await createPlannedExpense(scope.client, { id: sheet.form.id, ...payload }, scope.signal);
        setNotice('已登记计划支出，到期前会提醒你确认。');
      } else {
        await updatePlannedExpense(scope.client, sheet.form.id,
          { version: sheet.item.version, ...payload }, scope.signal);
        setNotice('已更新，预算按新的计划日归属月份。');
      }
      setSheet(undefined);
      await load();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'PLANNED_EXPENSE_VERSION_CONFLICT') {
        // 重读列表让 item.version 更新到最新，用户重开不会再带旧版本提交。
        setFormError('这条计划已在其他地方更新，请关闭后重新打开。');
        await load().catch(() => undefined);
      } else {
        setFormError('保存失败，请检查网络后重试。');
      }
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  async function convert() {
    if (sheet?.mode !== 'edit' || running.current) return;
    running.current = true;
    setSaving(true);
    setFormError('');
    const scope = manager.scope();
    try {
      const { entry } = await convertPlannedExpense(scope.client, sheet.form.id, {
        version: sheet.item.version,
        amount: sheet.form.amount,
        occurredOn: sheet.form.plannedOn,
        note: sheet.form.note.trim() || null,
      }, scope.signal);
      setSheet(undefined);
      // 入账日期是账本口径（可能与计划日不同），提示里说清楚，避免用户以为记错了日子。
      setNotice(entry
        ? `已记为实际支出 ¥${entry.amount}（入账日 ${entry.occurredOn}），这笔钱不会再重复计入预算。`
        : '已转为实际支出。');
      await load();
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : undefined;
      if (code === 'PLANNED_EXPENSE_STATE_CONFLICT') {
        // 已被取消或转换：重读列表，别让用户对着过期快照反复重试。
        setFormError('这条计划已取消或已转换，请关闭后刷新。');
        await load().catch(() => undefined);
      } else if (code === 'PLANNED_EXPENSE_VERSION_CONFLICT') {
        // 并发修改：重读拿到最新版本，用户重新确认后再提交。
        setFormError('这条计划已在其他地方更新，请关闭后重新打开再转换。');
        await load().catch(() => undefined);
      } else if (code === 'IDEMPOTENCY_RESULT_UNAVAILABLE') {
        // 提交过但结果已不可恢复：先让用户核对账本，不要直接重试造成重复入账。
        setFormError('上次转换结果无法确认，请先到账目里核对是否已入账，再决定是否重试。');
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        setFormError('这笔计划已经用不同金额或日期转换过，请到账目里核对后关闭。');
        await load().catch(() => undefined);
      } else if (code === undefined || code === 'NETWORK_ERROR' || code === 'TIMEOUT'
        || code === 'SERVICE_UNAVAILABLE' || code === 'LEDGER_RESULT_UNKNOWN') {
        // 提交结果未知（断连、5xx）：计划是否已转换不确定，保留原表单原样重试，
        // 服务端会按计划 ID、版本和载荷核对持久证据，不会重复入账。
        setFormError('转换结果未确认（网络或服务异常）。请保持本页不要改动，稍后原样重试。');
      } else {
        setFormError('转换未生效，计划仍占用预算，可重试。');
      }
    } finally {
      running.current = false;
      setSaving(false);
    }
  }


  async function cancel() {
    if (sheet?.mode !== 'edit' || running.current) return;
    running.current = true;
    setSaving(true);
    setFormError('');
    const scope = manager.scope();
    try {
      await cancelPlannedExpense(scope.client, sheet.form.id, sheet.item.version, scope.signal);
      setSheet(undefined);
      setNotice('已取消，这笔金额不再占用当月预算，也不会再提醒。');
      await load();
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : undefined;
      setFormError(code === 'PLANNED_EXPENSE_VERSION_CONFLICT' || code === 'PLANNED_EXPENSE_STATE_CONFLICT'
        ? '这条计划已在其他地方更新或已转换，请关闭后重新打开。'
        : '取消失败，请稍后重试。');
      if (code === 'PLANNED_EXPENSE_VERSION_CONFLICT' || code === 'PLANNED_EXPENSE_STATE_CONFLICT') {
        await load().catch(() => undefined);
      }
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  const month = today.slice(0, 7);
  // 只有打开已存在的计划时才需要按状态决定可用操作；新建没有状态。
  const selected = sheet?.mode === 'edit' ? sheet.item : undefined;
  const actions = selected && plannedExpenseActions(selected.status);
  const monthTotal = (items ?? [])
    .filter((item) => item.status === 'planned' && item.plannedOn.startsWith(month))
    .reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
  const sorted = [...(items ?? [])].sort((left, right) => {
    const rank = (item: PlannedExpense) => (item.status === 'planned' ? 0 : 1);
    return rank(left) - rank(right) || left.plannedOn.localeCompare(right.plannedOn);
  });

  return (
    <Page title="计划支出" scrollRef={page}>
      <Panel>
        <Text style={styles.summaryLabel}>本月计划占用</Text>
        <Text style={styles.summaryValue}>¥{(monthTotal / 100).toFixed(2)}</Text>
        <Text style={styles.summaryHint}>
          计入当月预算；转为实际支出后改为计入已支出，同一笔只算一次。
        </Text>
        <Button title="新增计划支出" onPress={openCreate} />
      </Panel>

      <Feedback text={notice} />
      <Feedback text={removeError} error />
      <Feedback text={error} error />
      {error ? <Button title="重试" secondary onPress={load} /> : null}

      {loading && !items ? <Text style={styles.empty}>正在读取…</Text> : null}
      {!loading && items && items.length === 0 ? (
        <Text style={styles.empty}>还没有计划支出。先登记一笔，到期前会在打开 App 时提醒你确认。</Text>
      ) : null}

      {sorted.length > 0 ? (
        <Panel>
          {sorted.map((item, index) => {
            const due = plannedDueLabel(item.plannedOn, today);
            const closed = item.status !== 'planned';
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={`${item.name}，¥${item.amount}，${item.plannedOn}，${plannedStatusLabel(item.status)}`}
                accessibilityHint="打开计划支出详情"
                onPress={() => openEdit(item)}
                style={[styles.row, index < sorted.length - 1 && styles.rowDivider]}
              >
                <View style={styles.rowMain}>
                  <View style={styles.rowTitle}>
                    <Text style={[styles.rowName, closed && styles.rowNameOff]} numberOfLines={1}>{item.name}</Text>
                    {item.status === 'planned' && due.label ? (
                      <Text style={[styles.badge, due.urgent && styles.badgeUrgent]}>{due.label}</Text>
                    ) : null}
                    {closed ? <Text style={styles.badgeClosed}>{plannedStatusLabel(item.status)}</Text> : null}
                  </View>
                  <Text style={styles.rowMeta}>¥{item.amount} · {item.plannedOn}</Text>
                  {item.note ? <Text style={styles.rowMeta} numberOfLines={1}>{item.note}</Text> : null}
                </View>
                <Text style={styles.rowArrow}>›</Text>
              </Pressable>
            );
          })}
        </Panel>
      ) : null}

      <ReminderDetailSheet
        visible={!!sheet}
        title={sheet?.mode === 'create' ? '新增计划支出'
          : selected?.status === 'canceled' ? '已取消的计划'
            : selected?.status === 'converted' ? '已转为实际支出' : '计划支出'}
        target={selected && actions?.includes('remove') ? { kind: 'plan', item: selected } : undefined}
        running={running}
        saving={saving}
        onClose={() => setSheet(undefined)}
        onResult={(removedId, message) => {
          setSheet(undefined);
          if (removedId) {
            setItems(rows => rows?.filter(row => row.id !== removedId));
            setNotice(message);
          } else {
            setRemoveError(message);
            page.current?.scrollTo({ y: 0, animated: false });
          }
          load();
        }}
      >
        {sheet && actions && !actions.includes('edit') ? (
          <>
            <View style={styles.closedSummary}>
              <Text style={styles.closedName}>{sheet.form.name}</Text>
              <Text style={styles.closedMeta}>¥{sheet.form.amount} · {sheet.form.plannedOn}</Text>
            </View>
            <Text style={styles.sheetHint}>
              {selected?.status === 'canceled'
                ? '已取消的计划不占用预算，也不会提醒。取消是终态，如需重新计划请新增一条。'
                : '这笔金额已经记为实际支出，不能再改回计划。如需撤销，请到账本删除对应的那笔支出。'}
            </Text>
          </>
        ) : sheet ? (
          <>
            <Field label="名称" value={sheet.form.name} maxLength={60}
              onChangeText={(name) => setSheet({ ...sheet, form: { ...sheet.form, name } })}
              placeholder="例如 手办尾款、房租" />
            <Field label="预计金额" value={sheet.form.amount} keyboardType="decimal-pad" prefix="¥"
              onChangeText={(amount) => setSheet({ ...sheet, form: { ...sheet.form, amount } })}
              placeholder="例如 299.00" />
            <Field label="计划日期" value={sheet.form.plannedOn} editable={false}
              hint="决定计入哪个月的预算" />
            <Button title="选择计划日期" secondary disabled={saving} onPress={() => setPickingDate(true)} />
            <Field label="备注" value={sheet.form.note} maxLength={120}
              onChangeText={(note) => setSheet({ ...sheet, form: { ...sheet.form, note } })}
              placeholder="选填" />
            <Feedback text={formError} error={!!formError} />
            <Button title={sheet.mode === 'create' ? '保存' : '保存修改'} busy={saving} onPress={submit} />
            {actions?.includes('convert') ? (
              <View style={styles.rowButtons}>
                <Button title="转为实际支出" secondary grow busy={saving} onPress={convert} />
                <Button title="取消计划" danger grow busy={saving} onPress={cancel} />
              </View>
            ) : null}
          </>
        ) : null}
      </ReminderDetailSheet>
      <DatePickerSheet
        visible={pickingDate && !!sheet}
        title="计划日期"
        value={sheet?.form.plannedOn}
        onPick={date => {
          if (date) setSheet(current => current
            ? { ...current, form: { ...current.form, plannedOn: date } } : current);
        }}
        onClose={() => setPickingDate(false)}
      />
    </Page>
  );
}

const createStyles = (palette: SettingsPalette) => StyleSheet.create({
  summaryLabel: { color: palette.muted, fontSize: typography.small },
  summaryValue: { color: palette.text, fontSize: 28, fontWeight: '700' },
  summaryHint: { color: palette.muted, fontSize: typography.small, marginBottom: spacing.sm },
  empty: { color: palette.muted, fontSize: typography.body, lineHeight: 22, paddingHorizontal: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 10 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.border },
  rowMain: { flex: 1, gap: 2 },
  rowTitle: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowName: { color: palette.text, fontSize: typography.body, fontWeight: '600', flexShrink: 1 },
  rowNameOff: { color: palette.muted, textDecorationLine: 'line-through' },
  rowMeta: { color: palette.muted, fontSize: typography.small },
  rowArrow: { color: palette.muted, fontSize: 18 },
  badge: {
    color: palette.text, fontSize: 11, paddingHorizontal: 6, paddingVertical: 1,
    borderRadius: radius.sm, backgroundColor: palette.surfaceHigh,
  },
  badgeUrgent: { backgroundColor: palette.primaryLow, color: palette.onPrimary },
  badgeClosed: {
    color: palette.muted, fontSize: 11, paddingHorizontal: 6, paddingVertical: 1,
    borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.border,
  },
  rowButtons: { flexDirection: 'row', gap: 10 },
  sheetHint: { color: palette.muted, fontSize: typography.small, lineHeight: 18 },
  closedSummary: { gap: 2, paddingVertical: spacing.xs },
  closedName: { color: palette.text, fontSize: typography.body, fontWeight: '600' },
  closedMeta: { color: palette.muted, fontSize: typography.small },
});
