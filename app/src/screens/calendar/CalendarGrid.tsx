import { ComponentRef, RefObject, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSettingsAppearance, type SettingsPalette } from '../../theme/settingsAppearance';
import { radius, spacing, typography } from '../../theme/tokens';
import { dateTitle, Day, leadingDays, monthDays, monthTitle, shiftMonth, weekdays } from './calendar';

export function MonthNavigation({ month, onChange, min = '1000-01', max = '9999-12', onTitle, titleRef }: {
  month: string; onChange: (month: string) => void; min?: string; max?: string; onTitle?: () => void;
  titleRef?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { palette } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(palette), [palette]);
  const step = (offset: number, label: string, symbol: string) => {
    const next = shiftMonth(month, offset), disabled = !next || next < min || next > max;
    return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint="切换显示月份"
      accessibilityState={{ disabled }} disabled={disabled} onPress={() => next && onChange(next)} style={[styles.arrow, disabled && styles.disabled]}>
      <Text style={styles.arrowText}>{symbol}</Text>
    </Pressable>;
  };
  return <View style={styles.navigation}>
    {step(-12, '上一年', '«')}{step(-1, '上个月', '‹')}
    {onTitle ? <Pressable ref={titleRef} accessibilityRole="button" accessibilityLabel={`选择月份，当前${monthTitle(month)}`} accessibilityHint="打开月份选择" onPress={onTitle} style={styles.monthButton}>
      <Text style={styles.month}>{monthTitle(month)}</Text>
    </Pressable> : <Text accessibilityRole="header" style={[styles.month, styles.monthButton]}>{monthTitle(month)}</Text>}
    {step(1, '下个月', '›')}{step(12, '下一年', '»')}
  </View>;
}

export function CalendarGrid({ month, days, selected, today, onSelect, min, max }: {
  month: string; days?: Day[]; selected?: string; today: string; onSelect: (date: string) => void; min?: string; max?: string;
}) {
  const { palette } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(palette), [palette]);
  const [focused, setFocused] = useState<string>();
  const cells = monthDays(month), lead = leadingDays(month);
  return <View>
    <View style={styles.week}>{weekdays.map(day => <Text key={day} style={styles.weekday}>{day}</Text>)}</View>
    <View style={styles.grid}>
      {Array.from({ length: lead }, (_, i) => <View key={`blank-${i}`} style={styles.cellWrap} importantForAccessibility="no-hide-descendants" />)}
      {cells.map((date, i) => {
        const row = days?.[i], disabled = !!min && date < min || !!max && date > max;
        const income = row?.income, expense = row?.expense;
        const summary = !row ? '' : !row.inRange ? '，筛选范围外' : `，收入${income}元，支出${expense}元`;
        return <View key={date} style={styles.cellWrap}>
          <Pressable accessibilityRole="button" accessibilityLabel={`${dateTitle(date)}${date === today ? '，今天' : ''}${summary}`}
            accessibilityHint={days ? '选择日期，查看当日收支汇总' : '选择此日期并关闭选择器'}
            accessibilityState={{ selected: selected === date, disabled }} disabled={disabled} focusable
            onFocus={() => setFocused(date)} onBlur={() => setFocused(undefined)} onPress={() => onSelect(date)}
            style={[styles.cell, days && styles.dataCell, row && !row.inRange && styles.outside, disabled && styles.disabled,
              selected === date && styles.selected, focused === date && styles.focused]}>
            <Text style={[styles.day, date === today && styles.today]}>{Number(date.slice(8))}</Text>
            {row ? row.inRange ? <>
              {expense !== '0.00' ? <Text numberOfLines={1} style={styles.expense}>−{expense}</Text> : null}
              {income !== '0.00' ? <Text numberOfLines={1} style={styles.income}>+{income}</Text> : null}
              {income === '0.00' && expense === '0.00' ? <Text style={styles.zero}>—</Text> : null}
            </> : <Text style={styles.zero}>范围外</Text> : null}
          </Pressable>
        </View>;
      })}
    </View>
  </View>;
}

const createStyles = (colors: SettingsPalette) => StyleSheet.create({
  navigation: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  arrow: { minWidth: 40, minHeight: 48, justifyContent: 'center', alignItems: 'center' },
  arrowText: { color: colors.primary, fontSize: typography.title },
  disabled: { opacity: 0.35 },
  monthButton: { flex: 1, minWidth: 80, paddingVertical: spacing.sm },
  month: { color: colors.text, textAlign: 'center', fontSize: typography.heading, fontWeight: '800' },
  week: { flexDirection: 'row', paddingVertical: spacing.sm },
  weekday: { width: '14.2857%', textAlign: 'center', color: colors.textSecondary, fontSize: typography.caption },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cellWrap: { width: '14.2857%', padding: 2 },
  cell: { minHeight: 48, paddingVertical: spacing.sm, paddingHorizontal: 1, alignItems: 'center', borderRadius: radius.sm,
    backgroundColor: colors.background, borderWidth: 1, borderColor: colors.transparent },
  dataCell: { minHeight: 76 },
  day: { color: colors.text, fontSize: typography.body },
  today: { color: colors.primary, fontWeight: '800' },
  income: { color: colors.success, fontSize: typography.small, maxWidth: '100%' },
  expense: { color: colors.danger, fontSize: typography.small, maxWidth: '100%' },
  zero: { color: colors.textSecondary, fontSize: typography.small },
  outside: { backgroundColor: colors.backgroundDeep, borderColor: colors.borderHigh, borderStyle: 'dashed' },
  selected: { borderColor: colors.primary, backgroundColor: colors.surfaceHigh, borderStyle: 'solid' },
  focused: { borderColor: colors.primary, borderWidth: 2 },
});
