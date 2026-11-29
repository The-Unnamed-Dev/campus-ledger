import { ComponentRef, RefObject, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Sheet } from '../../components/Sheet';
import {
  BudgetView,
  formatYuan,
  parseBudgetInput,
  periodName,
  periodRangeText,
  plannedAllocationUnavailable,
} from '../../budgets/budget';
import { useHomeAppearance } from '../../theme/homeAppearance';
import { lightHomeColors } from '../../theme/homeColors';
import { colors, spacing, typography } from '../../theme/tokens';

// 带入当前金额时去掉多余的 0，便于修改。
function editable(amount: string): string {
  return amount.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

export function budgetSaveMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'BUDGET_VERSION_CONFLICT':
        return '预算已在其他设备更新，已重新读取，请确认金额后再保存';
      case 'IDEMPOTENCY_RESULT_UNAVAILABLE':
        return '无法确认上次保存的结果，已重新读取当前预算，请核对后再操作';
      case 'REQUEST_IN_PROGRESS':
        return '上次保存仍在处理中，请稍后再点“保存”确认';
      case 'IDEMPOTENCY_CONFLICT':
        return '保存内容已变化，请确认后重新保存';
      case 'VALIDATION_ERROR':
        return '预算金额未通过校验，请检查后重试';
      case 'NETWORK_ERROR':
      case 'TIMEOUT':
        return '网络异常，保存结果尚未确认，请再点“保存”重试';
    }
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE' || (error.status ?? 0) >= 500) {
      return '服务暂时不可用，保存结果尚未确认，请稍后再点“保存”重试';
    }
  }
  return '预算未保存，请稍后重试';
}

// 预算设置弹层（PRD §8）：绑定打开时的周期起点与版本（Spec 04 §2、§3）。
// 同一金额重试复用原幂等键；金额或版本变化即为新操作。结果未知时不报成功。
export function BudgetSheet({
  visible,
  view,
  onClose,
  onSaved,
  onReload,
  returnFocus,
}: {
  visible: boolean;
  view: BudgetView;
  onClose: () => void;
  onSaved: (message: string) => void;
  onReload: () => void;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { manager } = useSession();
  const { appearance } = useHomeAppearance();
  const captionColor = appearance === 'light' ? lightHomeColors.textSecondary : colors.muted;
  const [amount, setAmount] = useState(view.budget ? editable(view.budget.amount) : '');
  const [fieldError, setFieldError] = useState<string>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = useRef(new FormOperation());
  const locked = useRef(false);
  const name = periodName(view.period);

  const save = async () => {
    if (locked.current) {
      return;
    }
    const parsed = parseBudgetInput(amount);
    if (!parsed.ok) {
      setFieldError(parsed.error);
      return;
    }
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setNotice('登录状态已变化，请重新登录后再设置预算');
      return;
    }
    const body = {
      period: view.period,
      start: view.start,
      amount: parsed.amount,
      expectedVersion: view.budget?.version ?? 0,
    };
    locked.current = true;
    setBusy(true);
    setNotice('');
    try {
      const saved = await scope.client.put<BudgetView>('/budgets', body, {
        headers: { 'Idempotency-Key': operation.current.for(body) },
        signal: scope.signal,
      });
      if (!scope.current()) {
        return;
      }
      operation.current.clear();
      onSaved(`${name}预算已设为 ${formatYuan(saved.budget?.amount ?? parsed.amount)}`);
    } catch (error) {
      if (!scope.current()) {
        return;
      }
      setNotice(budgetSaveMessage(error));
      if (
        error instanceof ApiError &&
        (error.code === 'BUDGET_VERSION_CONFLICT' || error.code === 'IDEMPOTENCY_RESULT_UNAVAILABLE')
      ) {
        onReload();
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const spent = view.progress ? formatYuan(view.progress.spent) : '进度不可用';
  // #104：计划占用只在服务返回 allocation 时展示；缺失要标明「暂不可用」而不是当成零。
  const allocation = view.progress?.allocation;
  const planned = allocation && allocation.planned !== '0.00'
    ? `（含计划占用 ${formatYuan(allocation.planned)}）`
    : plannedAllocationUnavailable(view) ? '（计划占用暂不可用）' : '';
  return (
    <Sheet
      visible={visible}
      title={`设置${name}预算`}
      appearance="homeSettings"
      onClose={onClose}
      closable={!busy}
      returnFocus={returnFocus}
    >
      <Text style={[styles.range, { color: captionColor }]}>
        {periodRangeText(view.start, view.end)} · {name}已支出 {spent}{planned}
      </Text>
      <Field
        label="预算金额（元）"
        value={amount}
        onChangeText={text => {
          setAmount(text);
          setFieldError(undefined);
          setNotice('');
        }}
        error={fieldError}
        colorScheme={appearance}
        keyboardType="decimal-pad"
        maxLength={16}
        placeholder="例如 1500"
        onSubmitEditing={() => {
          save();
        }}
      />
      <Text style={[styles.hint, { color: captionColor }]}>
        {view.budget ? `当前预算 ${formatYuan(view.budget.amount)}` : '当前未设置'}
        。周预算和月预算分别设置，互不影响。
      </Text>
      <Feedback text={notice} error colorScheme={appearance} />
      <View style={styles.rowButtons}>
        <Button title="取消" secondary onPress={onClose} disabled={busy} colorScheme={appearance} grow />
        <Button
          title="保存"
          onPress={() => {
            save();
          }}
          busy={busy}
          colorScheme={appearance}
          grow
        />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  range: { fontSize: typography.small + 1 },
  hint: { fontSize: typography.small },
  rowButtons: { flexDirection: 'row', gap: spacing.sm },
});
