import { ComponentRef, RefObject, useRef, useState } from 'react';
import { StyleSheet, Text, View , Pressable } from 'react-native';
import { Button, Feedback } from '../../components/AccountUI';
import { ConfirmationSheet } from '../../components/ConfirmationSheet';
import { useChat } from '../../ai/ChatProvider';
import { Sheet } from '../../components/Sheet';
import { LogoutConfirm, Segmented } from '../../components/HomeParts';
import { type HomeAppearance, useHomeAppearance } from '../../theme/homeAppearance';
import { lightHomeColors } from '../../theme/homeColors';
import { colors, spacing, typography } from '../../theme/tokens';

const appearanceOptions: { value: HomeAppearance; label: string }[] = [
  { value: 'dark', label: '暗色' },
  { value: 'light', label: '亮色' },
];

export function SettingsSheet({
  visible,
  onClose,
  account,
  budgetTitle,
  budgetReady,
  onAdjustBudget,
  onChangePassword,
  onPhoneSecurity,
  onReminderSettings,
  onSubscriptions,
  onPlannedExpenses,
  onLogout,
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  account: string;
  budgetTitle: string;
  budgetReady: boolean;
  onAdjustBudget: () => void;
  onChangePassword: () => void;
  onPhoneSecurity?: () => void;
  onReminderSettings: () => void;
  onSubscriptions: () => void;
  onPlannedExpenses: () => void;
  onLogout: () => void;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revokeRequested, setRevokeRequested] = useState(false);
  const revokeOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const { chat, state: chatState } = useChat();
  const { appearance, selectAppearance, saveFailed } = useHomeAppearance();
  const light = appearance === 'light';
  const captionStyle = [styles.account, light && styles.lightAccount];
  const controlAppearance = { colorScheme: appearance, appearance: 'settings' } as const;
  return (
    <Sheet
      visible={visible}
      title="设置"
      appearance="homeSettings"
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <Text style={captionStyle}>当前账号：{account}</Text>
      <View style={styles.controls}>
        <View style={styles.appearance}>
          <Segmented
            {...controlAppearance}
            label="首页外观"
            options={appearanceOptions}
            value={appearance}
            onChange={selectAppearance}
          />
          {saveFailed ? (
            <Text accessibilityLiveRegion="polite" style={[styles.saveError, light && styles.lightSaveError]}>
              外观未能保存，请重新选择
            </Text>
          ) : null}
        </View>
        <Button {...controlAppearance} title={budgetTitle} secondary disabled={!budgetReady} onPress={onAdjustBudget} />
        {onPhoneSecurity ? (
          <>
            <Button {...controlAppearance} title="手机号与安全" secondary onPress={onPhoneSecurity} />
            <Text style={captionStyle}>绑定、更换手机号或修改密码</Text>
          </>
        ) : (
          <Button {...controlAppearance} title="修改密码" secondary onPress={onChangePassword} />
        )}
        <Button {...controlAppearance} title="提醒设置" secondary onPress={onReminderSettings} />
        {chatState.consent?.granted ? <Button {...controlAppearance} title="撤回小禾账单授权" secondary ref={revokeOpener}
          disabled={chatState.busy} onPress={() => setConfirmRevoke(true)} /> : null}
        {revokeRequested ? <Feedback {...controlAppearance} error={!!chatState.message}
          text={chatState.busy ? '正在撤回授权…' : chatState.message || (chatState.consent?.granted === false ? '小禾账单授权已撤回' : '')} /> : null}
        <Button {...controlAppearance} title="订阅管理" secondary onPress={onSubscriptions} />
        <Button {...controlAppearance} title="计划支出" secondary onPress={onPlannedExpenses} />
        <Text style={captionStyle}>登记未来要花的钱，计入对应月份预算</Text>
        {confirmLogout ? (
          <LogoutConfirm
            {...controlAppearance}
            onCancel={() => setConfirmLogout(false)}
            onConfirm={onLogout}
          />
        ) : (
          <View style={styles.rowButtons}>
            <Button {...controlAppearance} title="关闭" secondary onPress={onClose} grow />
            <Button {...controlAppearance} title="退出登录" danger onPress={() => setConfirmLogout(true)} grow />
          </View>
        )}
      </View>
      {confirmRevoke && chatState.consent?.granted ? <ConfirmationSheet title="撤回小禾账单授权？"
        message="撤回后，小禾会停止发送账单。下次提问时，你可以重新同意。"
        confirmLabel="撤回授权" danger returnFocus={revokeOpener} onCancel={() => setConfirmRevoke(false)}
        onConfirm={() => { setConfirmRevoke(false); setRevokeRequested(true); chat.changeConsent(false); }} /> : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  account: { color: colors.textSecondary, fontSize: typography.small + 1 },
  lightAccount: { color: lightHomeColors.textSecondary },
  controls: { alignSelf: 'center', width: '92%', gap: spacing.md },
  appearance: { gap: spacing.xs },
  saveError: { color: colors.dangerText, fontSize: typography.small },
  lightSaveError: { color: lightHomeColors.danger },
  rowButtons: { flexDirection: 'row', gap: 10 },
});
