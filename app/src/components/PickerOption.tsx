import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useSettingsAppearance } from '../theme/settingsAppearance';
import { colors, font, radius, typography } from '../theme/tokens';
import { Icon } from './Icon';

// 复用 PRD 分类选择器的选项行和金边勾选状态。
export function PickerOption({ label, hint, selected, onPress, leading }: {
  label: string; hint?: string; selected: boolean; onPress: () => void; leading?: ReactNode;
}) {
  const { appearance, palette } = useSettingsAppearance();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityHint={hint} accessibilityState={{ selected }} onPress={onPress}
      style={[styles.option, selected && styles.selected, appearance && {
        borderColor: selected ? palette.primary : palette.border,
        backgroundColor: selected ? palette.selectionTint : palette.backgroundDeep,
      }]}>
      {leading}
      <Text style={[styles.label, { color: palette.text }]}>{label}</Text>
      {selected ? <Icon name="check" size={22} color={palette.primary} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  option: {
    minHeight: 52, paddingVertical: 6, paddingHorizontal: 12,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    backgroundColor: colors.backgroundDeep, flexDirection: 'row', alignItems: 'center', gap: 12,
  },
  selected: { borderColor: colors.primary, backgroundColor: colors.selectionTint },
  label: { flex: 1, color: colors.text, fontSize: typography.form, fontFamily: font },
});
