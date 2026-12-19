import { type ComponentRef, type RefObject } from 'react';
import { type Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Feedback } from './AccountUI';
import { Sheet } from './Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { useSettingsAppearance } from '../theme/settingsAppearance';
import { colors, spacing, typography } from '../theme/tokens';

export function ConfirmationSheet({ title, message, confirmLabel, cancelLabel = '取消', onConfirm, onCancel,
  danger, returnFocus, inline, busy, error }: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
  inline?: boolean;
  busy?: boolean;
  error?: string;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
  const { palette } = useSettingsAppearance();
  // 在已有详情弹层内沿用清除预算的确认区，避免叠加第二层遮罩。
  if (inline) {
    return <View style={[styles.inline, { borderTopColor: palette.border }]}>
      <Text accessibilityRole="header" accessibilityLiveRegion="polite"
        style={[styles.message, { color: palette.text }]}>{title}</Text>
      <Text style={[styles.explanation, { color: palette.textSecondary }]}>{message}</Text>
      <Feedback text={error} error />
      <View style={styles.row}>
        <Button title={cancelLabel} grow secondary disabled={busy} onPress={onCancel} />
        <Button title={confirmLabel} grow danger={danger} busy={busy} onPress={onConfirm} />
      </View>
    </View>;
  }
  const textColor = appearance === 'light' ? lightHomeColors.text : colors.text;
  const buttonAppearance = { colorScheme: appearance, appearance: 'settings' } as const;
  return <Sheet visible title={title} onClose={onCancel} returnFocus={returnFocus} appearance="homeSettings">
    <Text style={[styles.message, { color: textColor }]}>{message}</Text>
    <View style={styles.actions}>
      <Button {...buttonAppearance} title={cancelLabel} secondary onPress={onCancel} />
      <Button {...buttonAppearance} title={confirmLabel} danger={danger} onPress={onConfirm} />
    </View>
  </Sheet>;
}

const styles = StyleSheet.create({
  message: { fontSize: typography.body },
  actions: { gap: spacing.sm },
  inline: { borderTopWidth: 1, paddingTop: spacing.sm, gap: spacing.sm },
  explanation: { fontSize: typography.caption, lineHeight: 20 },
  row: { flexDirection: 'row', gap: spacing.sm },
});
