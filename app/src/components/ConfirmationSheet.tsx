import { type ComponentRef, type RefObject } from 'react';
import { type Pressable, StyleSheet, Text, View } from 'react-native';
import { Button } from './AccountUI';
import { Sheet } from './Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, spacing, typography } from '../theme/tokens';

export function ConfirmationSheet({ title, message, confirmLabel, cancelLabel = '取消', onConfirm, onCancel,
  danger, returnFocus }: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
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
});
