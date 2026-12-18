import { ComponentRef, RefObject, useEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Sheet } from '../../components/Sheet';
import {
  asBudgetView,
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

export function budgetClearMessage(error: unknown, uncertain = false): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'BUDGET_VERSION_CONFLICT':
        return '预算状态已变化，已重新读取，请确认后再操作';
      case 'IDEMPOTENCY_RESULT_UNAVAILABLE':
        return '无法确认上次清除的结果，已重新读取当前预算，请核对后再操作';
      case 'REQUEST_IN_PROGRESS':
        return '上次清除仍在处理中，请稍后再点“确认清除”确认';
      case 'IDEMPOTENCY_CONFLICT':
        return '清除请求已失效，请重新确认后再清除';
      case 'VALIDATION_ERROR':
      case 'INVALID_IDEMPOTENCY_KEY':
        return '清除请求参数异常，请重新确认后再试';
      case 'AUTHENTICATION_FAILED':
        return '登录状态已失效，请重新登录后再操作';
      case 'NETWORK_ERROR':
      case 'TIMEOUT':
        return '网络异常，清除结果尚未确认，请再点“确认清除”重试';
    }
    if (error.code === 'NOT_FOUND' || error.status === 404) {
      return uncertain
        ? '尚无法确认清除结果，已重新读取当前预算；若预算仍在请稍后重试'
        : '未确认到可清除的预算，已重新读取当前状态；若预算仍在请稍后重试';
    }
    if (error.status === 401) {
      return '登录状态已失效，请重新登录后再操作';
    }
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE' || (error.status ?? 0) >= 500) {
      return '服务暂时不可用，清除结果尚未确认，请稍后再点“确认清除”重试';
    }
  }
  return '预算未能清除，请稍后重试';
}

function isUncertainClearFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) {
    return false;
  }
  return (
    error.code === 'NETWORK_ERROR' ||
    error.code === 'TIMEOUT' ||
    error.code === 'REQUEST_IN_PROGRESS' ||
    error.code === 'SERVICE_UNAVAILABLE' ||
    error.status === 503 ||
    (error.status ?? 0) >= 500
  );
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
  const light = appearance === 'light';
  const captionColor = light ? lightHomeColors.textSecondary : colors.muted;
  const dangerColor = light ? lightHomeColors.danger : colors.dangerText;
  const confirmBorderColor = light ? lightHomeColors.border : colors.border;
  const confirmTextColor = light ? lightHomeColors.textSecondary : colors.textSecondary;
  const [amount, setAmount] = useState(view.budget ? editable(view.budget.amount) : '');
  const [fieldError, setFieldError] = useState<string>();
  const [notice, setNotice] = useState('');
  const [pendingAction, setPendingAction] = useState<'save' | 'clear' | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const operation = useRef(new FormOperation());
  const clearOperation = useRef(new FormOperation());
  const clearUncertain = useRef(false);
  const locked = useRef(false);
  const busy = pendingAction !== null;
  const showConfirmClear = confirmClear && view.budget !== null;
  const name = periodName(view.period);
  const budgetVersion = view.budget?.version ?? null;
  const wasVisible = useRef(visible);

  useEffect(() => {
    if (!visible) {
      wasVisible.current = false;
      setFieldError(undefined);
      setNotice('');
      setConfirmClear(false);
      operation.current.clear();
      clearOperation.current.clear();
      clearUncertain.current = false;
      return;
    }
    if (!wasVisible.current) {
      wasVisible.current = true;
      setAmount(view.budget ? editable(view.budget.amount) : '');
    }
  }, [visible, view.budget]);

  useEffect(() => {
    setConfirmClear(false);
    clearOperation.current.clear();
    clearUncertain.current = false;
  }, [view.period, view.start, budgetVersion]);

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
    setPendingAction('save');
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
      setPendingAction(null);
    }
  };

  const clear = async () => {
    if (locked.current || !view.budget) {
      return;
    }
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setNotice('登录状态已变化，请重新登录后再操作预算');
      return;
    }
    const version = view.budget.version;
    const idempotencyKey = clearOperation.current.for({
      op: 'delete',
      period: view.period,
      start: view.start,
      version,
    });
    locked.current = true;
    setPendingAction('clear');
    setNotice('');
    try {
      const cleared = await scope.client.delete<unknown>(
        `/budgets?period=${view.period}&start=${view.start}`,
        {
          headers: {
            'Idempotency-Key': idempotencyKey,
            'x-budget-version': String(version),
          },
          signal: scope.signal,
        },
      );
      if (!scope.current()) {
        return;
      }
      const parsed = asBudgetView(cleared, view.period, view.start);
      if (!parsed || parsed.budget !== null) {
        clearUncertain.current = true;
        setNotice('清除结果尚未确认，已重新读取当前预算，请核对后再操作');
        onReload();
        return;
      }
      clearOperation.current.clear();
      clearUncertain.current = false;
      setConfirmClear(false);
      onSaved(`${name}预算已清除`);
    } catch (error) {
      if (!scope.current()) {
        return;
      }
      const uncertain = isUncertainClearFailure(error);
      if (uncertain) {
        clearUncertain.current = true;
      } else if (error instanceof ApiError) {
        if (error.code === 'BUDGET_VERSION_CONFLICT' || error.code === 'IDEMPOTENCY_RESULT_UNAVAILABLE') {
          clearOperation.current.clear();
          clearUncertain.current = false;
          setConfirmClear(false);
          onReload();
        } else if (error.code === 'NOT_FOUND' || error.status === 404) {
          // 回退旧服务或此前未知提交时保留原键，避免恢复后重复换键。
          if (!clearUncertain.current) {
            clearOperation.current.clear();
          }
          onReload();
        } else if (
          error.code === 'IDEMPOTENCY_CONFLICT' ||
          error.code === 'VALIDATION_ERROR' ||
          error.code === 'INVALID_IDEMPOTENCY_KEY'
        ) {
          clearOperation.current.clear();
          clearUncertain.current = false;
        }
      }
      setNotice(budgetClearMessage(error, clearUncertain.current));
    } finally {
      locked.current = false;
      setPendingAction(null);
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
        editable={!busy && !showConfirmClear}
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
      {showConfirmClear && view.budget ? (
        <View style={[styles.confirmBox, { borderTopColor: confirmBorderColor }]}>
          <Text style={[styles.confirmText, { color: confirmTextColor }]}>
            是否清除{name}预算（当前 {formatYuan(view.budget.amount)}）？
          </Text>
          <View style={styles.rowButtons}>
            <Button
              title="保留"
              secondary
              onPress={() => {
                if (locked.current) {
                  return;
                }
                setConfirmClear(false);
                setNotice('');
              }}
              disabled={busy}
              colorScheme={appearance}
              grow
            />
            <Button
              title="确认清除"
              danger
              onPress={() => {
                clear();
              }}
              busy={pendingAction === 'clear'}
              disabled={pendingAction === 'save'}
              colorScheme={appearance}
              grow
            />
          </View>
        </View>
      ) : (
        <>
          <View style={styles.rowButtons}>
            <Button
              title="取消"
              secondary
              onPress={() => {
                if (!locked.current) {
                  onClose();
                }
              }}
              disabled={busy}
              colorScheme={appearance}
              grow
            />
            <Button
              title="保存"
              onPress={() => {
                save();
              }}
              busy={pendingAction === 'save'}
              disabled={pendingAction === 'clear'}
              colorScheme={appearance}
              grow
            />
          </View>
          {view.budget ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`清除${name}预算`}
              accessibilityHint={`删除${name}预算设置并回到未设置状态`}
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => {
                if (locked.current) {
                  return;
                }
                Keyboard.dismiss();
                setFieldError(undefined);
                setNotice('');
                setConfirmClear(true);
              }}
              style={({ pressed }) => [
                styles.clearLink,
                (pressed || busy) && styles.clearLinkDim,
              ]}
            >
              <Text style={[styles.clearLinkText, { color: dangerColor }]}>
                清除{name}预算
              </Text>
            </Pressable>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  range: { fontSize: typography.small + 1 },
  hint: { fontSize: typography.small },
  rowButtons: { flexDirection: 'row', gap: spacing.sm },
  confirmBox: {
    borderTopWidth: 1,
    paddingTop: spacing.sm,
    gap: spacing.sm,
  },
  confirmText: {
    fontSize: typography.caption,
    lineHeight: 20,
  },
  clearLink: {
    alignSelf: 'center',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  clearLinkDim: { opacity: 0.55 },
  clearLinkText: {
    fontSize: typography.form,
    fontWeight: '600',
  },
});
