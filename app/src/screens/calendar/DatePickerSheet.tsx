import { ComponentRef, RefObject } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ui } from '../../components/AccountUI';
import { Icon } from '../../components/Icon';
import { colors, radius, spacing } from '../../theme/tokens';
import { DatePickerSheet as LedgerDatePickerSheet } from '../ledger/LedgerSheets';
import { PICKER_MAX, PICKER_MIN } from './calendar';

export function DateField({ label, value, onPress, fieldRef }: {
  label: string; value?: string; onPress: () => void; fieldRef: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  return <Pressable ref={fieldRef} accessibilityRole="button" accessibilityLabel={`${label}：${value ?? '选择日期'}`} accessibilityHint="打开日期选择器" onPress={onPress} style={styles.field}>
    <View style={styles.label}><Text style={ui.caption}>{label}</Text><Text style={ui.heading}>{value ?? '选择日期'}</Text></View>
    <Icon name="calendar" color={colors.primary} />
  </Pressable>;
}

// Adapt the shared PRD date picker to optional filter bounds.
export function DatePickerSheet({ title, value, min = PICKER_MIN, max = PICKER_MAX, today, onPick, onClose, returnFocus }: {
  title: string; value?: string; min?: string; max?: string; today: string; onPick: (date?: string) => void; onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  return <LedgerDatePickerSheet visible title={title} value={value} min={min} max={max} today={today}
    allowClear onPick={date => onPick(date ?? undefined)} onClose={onClose} returnFocus={returnFocus} />;
}
const styles = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 48, padding: spacing.sm,
    borderWidth: 1, borderColor: colors.borderHigh, borderRadius: radius.md, backgroundColor: colors.background },
  label: { flex: 1, flexShrink: 1 },
});
