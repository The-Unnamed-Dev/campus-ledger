import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { AccessibilityInfo, findNodeHandle, Keyboard, Pressable, StyleSheet, Text } from 'react-native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { ConfirmationSheet } from '../components/ConfirmationSheet';
import { Sheet } from '../components/Sheet';
import { removePlannedExpense, type PlannedExpense } from '../planned-expenses/plannedExpenseApi';
import { removeSubscription, type Subscription } from '../subscriptions/subscriptionApi';
import { useSettingsAppearance } from '../theme/settingsAppearance';
import { spacing, typography } from '../theme/tokens';

type Target = { kind: 'subscription'; item: Subscription } | { kind: 'plan'; item: PlannedExpense };

function consequences(target: Target) {
  if (target.kind === 'subscription') {
    return target.item.enabled
      ? '将从订阅列表移除并停止后续提醒，移除后无法恢复。'
      : '将从订阅列表移除，移除后无法恢复。';
  }
  switch (target.item.status) {
    case 'planned':
      return '将从计划列表移除，释放计划日所在月份的预算占用并停止提醒。移除后无法恢复。';
    case 'canceled':
      return '将从计划列表移除，移除后无法恢复。';
    case 'converted':
      return '仅从计划列表移除，不影响账本中已入账的实际支出。移除后无法恢复。';
  }
}

export function ReminderDetailSheet({
  visible, title, target, running, saving, onClose, onResult, footer, children,
}: {
  visible: boolean;
  title: string;
  target?: Target;
  running: RefObject<boolean>;
  saving: boolean;
  onClose: () => void;
  onResult: (removedId: string | undefined, message: string) => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { manager } = useSession();
  const { palette } = useSettingsAppearance();
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const restoreFocus = useRef(false);

  function cancelConfirmation() {
    if (running.current) return;
    // 断连时服务端可能已经提交，此时不能承诺保留，也不能回到可能已失效的详情。
    if (uncertain) {
      setUncertain(false);
      onResult(undefined, '上次移除结果尚未确认，请核对列表。');
    } else {
      restoreFocus.current = true;
    }
    setConfirming(false);
    setError('');
  }

  async function remove() {
    if (!target || !confirming || running.current) return;
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      setError('请先确认登录状态。');
      return;
    }
    running.current = true;
    setRemoving(true);
    setError('');
    try {
      // 始终使用打开详情时的记录。编辑中的草稿和重读后的新版本都不能替代这次确认。
      const receipt = target.kind === 'subscription'
        ? await removeSubscription(scope.client, target.item, scope.signal)
        : await removePlannedExpense(scope.client, target.item, scope.signal);
      if (!scope.current()) return;
      if (receipt?.deleted !== true || !Number.isInteger(receipt.version) || receipt.version < target.item.version) {
        setUncertain(true);
        setError('移除结果尚未确认，请稍后再点“确认移除”重试。');
        return;
      }
      setConfirming(false);
      setUncertain(false);
      onResult(target.item.id, target.kind === 'subscription' ? '已移除订阅。' : '已移除计划。');
    } catch (failure) {
      if (!scope.current()) return;
      const status = failure instanceof ApiError ? failure.status : undefined;
      if (status === 404 || status === 409) {
        setConfirming(false);
        setUncertain(false);
        onResult(undefined, status === 404
          ? '记录不存在或当前服务尚不支持移除，请核对列表。'
          : '记录版本冲突，请核对列表后重新操作。');
      } else {
        if (status !== 400) setUncertain(true);
        setError(status === 400 ? '移除请求无效，请重新打开详情后再试。'
          : '移除结果尚未确认，请检查网络或稍后再点“确认移除”重试。');
      }
    } finally {
      running.current = false;
      if (scope.current()) setRemoving(false);
    }
  }

  const action = target && !confirming ? (
    <Pressable
      ref={node => {
        if (!node || !restoreFocus.current) return;
        restoreFocus.current = false;
        const handle = findNodeHandle(node);
        if (handle) AccessibilityInfo.setAccessibilityFocus(handle);
      }}
      accessibilityRole="button"
      accessibilityLabel={target.kind === 'subscription' ? '移除订阅' : '移除计划'}
      accessibilityHint="查看移除影响并再次确认"
      accessibilityState={{ disabled: saving }}
      disabled={saving}
      style={({ pressed }) => [styles.action, (saving || pressed) && styles.dim]}
      onPress={() => {
        if (running.current) return;
        Keyboard.dismiss();
        setConfirming(true);
      }}
    >
      <Text style={[styles.label, { color: palette.dangerText }]}>移除</Text>
    </Pressable>
  ) : null;
  return (
    <Sheet visible={visible} title={title} headerAction={action}
      closable={!saving && !removing} onClose={confirming ? cancelConfirmation : onClose}
      contentKey={confirming ? 'remove' : 'details'} footer={confirming ? undefined : footer}>
      {confirming && target ? (
        <>
          <Text style={[styles.summary, { color: palette.textSecondary }]}>
            ¥{target.item.amount} · {target.kind === 'subscription'
              ? `下次续费 ${target.item.nextRenewalOn}` : `计划日期 ${target.item.plannedOn}`}
          </Text>
          <ConfirmationSheet inline danger title={`是否移除「${target.item.name}」？`} message={consequences(target)}
            cancelLabel={uncertain ? '返回列表' : '保留'} confirmLabel="确认移除"
            onCancel={cancelConfirmation} onConfirm={() => { remove(); }}
            busy={removing} error={error} />
        </>
      ) : children}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  action: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xs },
  label: { fontSize: typography.form, fontWeight: '600' },
  dim: { opacity: 0.55 },
  summary: { fontSize: typography.caption },
});
