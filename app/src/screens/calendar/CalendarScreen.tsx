import { ComponentRef, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Button, Feedback, Field, Panel, ui } from '../../components/AccountUI';
import { Segmented, TabBar } from '../../components/HomeParts';
import { Sheet } from '../../components/Sheet';
import { businessToday } from '../../budgets/budget';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { font, radius, spacing, typography } from '../../theme/tokens';
import { AddEntryModal } from '../ledger/AddEntryModal';
import { useAddEntry } from '../ledger/useAddEntry';
import { CalendarGrid, MonthNavigation } from './CalendarGrid';
import { CalendarQuery, dateTitle, Direction, PICKER_MAX, PICKER_MIN, queryPath, shiftDay } from './calendar';
import { DateField, DatePickerSheet } from './DatePickerSheet';
import { useCalendar } from './useCalendar';

type Range = 'all' | 'today' | 'week' | 'custom';
type Props = NativeStackScreenProps<RootStackParamList, 'Calendar'>;

export function CalendarScreen({ navigation }: Props) {
  const { palette: colors } = useSettingsAppearance();
  const caption = [ui.caption, { color: colors.textSecondary }];
  const heading = [ui.heading, { color: colors.text }];
  const today = businessToday();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [range, setRange] = useState<Range>('all');
  const [direction, setDirection] = useState<'all' | Direction>('all');
  const [start, setStart] = useState<string>();
  const [end, setEnd] = useState<string>();
  const [picker, setPicker] = useState<'start' | 'end' | 'month'>();
  const [selected, setSelected] = useState<{ date: string; key: string }>();
  const startRef = useRef<ComponentRef<typeof Pressable>>(null);
  const endRef = useRef<ComponentRef<typeof Pressable>>(null);
  const monthRef = useRef<ComponentRef<typeof Pressable>>(null);
  const from = range === 'custom' ? start : range === 'today' ? today : range === 'week' ? shiftDay(today, -6) : undefined;
  const to = range === 'custom' ? end && shiftDay(end, 1) : range === 'all' ? undefined : shiftDay(today, 1);
  const query: CalendarQuery = { month, from, to, direction: direction === 'all' ? undefined : direction };
  const key = queryPath(query), { state, reload } = useCalendar(query);
  const recorder = useAddEntry(reload);
  const chosen = selected?.key === key ? selected.date : undefined;
  const view = state.status === 'ready' ? state.view : undefined;
  const day = view?.days.find(item => item.date === chosen);
  const resetSelection = () => { setSelected(undefined); navigation.setParams({ selection: undefined }); };
  const changeMonth = (next: string) => { resetSelection(); setMonth(next); };
  const changeRange = (next: Range) => {
    resetSelection(); setRange(next);
    if (next === 'today' || next === 'week') { setMonth(today.slice(0, 7)); }
  };
  const pickDate = (value?: string) => {
    resetSelection();
    if (picker === 'start') { setStart(value); } else { setEnd(value); }
    setPicker(undefined);
  };
  const rangeText = range === 'all' ? '整月' : range === 'today' ? `今天 ${today}` : range === 'week' ? `近7天 ${from} 至 ${today}` :
    `${start ?? '不限起始'} 至 ${end ?? '不限结束'}（包含结束日）`;
  const directionText = direction === 'all' ? '全部收支' : direction === 'income' ? '收入' : '支出';
  return <View style={[styles.flex, { backgroundColor: colors.background }]}>
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.flex} accessibilityElementsHidden={!!picker} importantForAccessibility={picker ? 'no-hide-descendants' : 'auto'}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={[ui.title, { color: colors.text }]}>账单 · 日历</Text>
        <Panel solid>
          <Segmented label="时间段" options={[{ value: 'all', label: '整月' }, { value: 'today', label: '今天' }, { value: 'week', label: '近7天' }, { value: 'custom', label: '自定义' }]} value={range} onChange={changeRange} />
          {range === 'custom' ? <View style={styles.fields}>
            <DateField label="起始日期" value={start} fieldRef={startRef} onPress={() => setPicker('start')} />
            <DateField label="结束日期" value={end} fieldRef={endRef} onPress={() => setPicker('end')} />
          </View> : null}
          <Segmented label="收支类型" options={[{ value: 'all', label: '全部' }, { value: 'income', label: '收入' }, { value: 'expense', label: '支出' }]} value={direction} onChange={value => { resetSelection(); setDirection(value); }} />
          <Text style={caption}>{month} · {rangeText} · {directionText}</Text>
          <Text style={caption}>概览仅计当前显示月份与筛选范围的交集</Text>
        </Panel>
        {state.status === 'loading' ? <View accessibilityLabel="正在读取月历" accessibilityHint="请等待读取完成" accessibilityState={{ busy: true }}>
          <ActivityIndicator color={colors.primary} /><Feedback text="正在读取月历…" />
        </View> : null}
        {state.status === 'error' ? <Panel solid><Feedback text={state.message} error /><Button title="重新读取月历" onPress={reload} /></Panel> : null}
        {view ? <Panel solid>
          <Text accessibilityRole="header" style={heading}>{month} 收支概览</Text>
          <View style={styles.totals}>
            {(['income', 'expense', 'balance'] as const).map(field => <View key={field} style={[styles.total, view.totals[field].length > 12 && styles.totalWide]}>
              <Amount label={field === 'income' ? '收入' : field === 'expense' ? '支出' : '结余'} amount={view.totals[field]} kind={field === 'balance' ? undefined : field} />
            </View>)}
          </View>
          {!view.days.some(item => item.inRange) ? <Feedback text="当前月份与筛选时间段没有交集，可切换月份或调整筛选" /> :
            view.totals.income === '0.00' && view.totals.expense === '0.00' ? <Feedback text="本月当前筛选范围内暂无收支" /> : null}
        </Panel> : null}
        <Panel solid>
          <MonthNavigation month={month} onChange={changeMonth} onTitle={() => setPicker('month')} titleRef={monthRef} />
          <Text style={caption}>＋收入　−支出　—无收支；范围外日期不计入概览</Text>
          {view ? <CalendarGrid month={month} days={view.days} selected={chosen} today={today} onSelect={date => {
            setSelected({ date, key }); navigation.setParams({ selection: { ...query, date } });
            navigation.navigate('DailyLedger', { date });
          }} /> : <Feedback text="月历读取成功后可选择日期" />}
          <Button title="回到本月" secondary onPress={() => changeMonth(today.slice(0, 7))} />
        </Panel>
        {day ? <Panel solid>
          <Text accessibilityRole="header" style={heading}>{dateTitle(day.date)}</Text>
          {day.inRange ? <>
            <Text style={caption}>所选日期 · 当前筛选收支</Text>
            <Amount label="收入" amount={day.income!} kind="income" /><Amount label="支出" amount={day.expense!} kind="expense" />
          </> : <Feedback text="所选日期在筛选范围外，不计入当前概览" />}
        </Panel> : null}
      </ScrollView>
      <TabBar active="ledger" followHomeAppearance onHome={() => navigation.popTo('Main', { screen: 'Home' })}
        onLedger={() => navigation.popTo('Main', { screen: 'Ledger' })}
        onAdd={recorder.show} onImport={() => navigation.popTo('Main', { screen: 'ImportBills' })} />
    </SafeAreaView>
    {picker === 'start' || picker === 'end' ? <DatePickerSheet key={picker} title={picker === 'start' ? '选择起始日期' : '选择结束日期'}
      value={picker === 'start' ? start : end} min={picker === 'end' ? start ?? PICKER_MIN : PICKER_MIN}
      max={picker === 'start' ? end ?? PICKER_MAX : PICKER_MAX} today={today} onPick={pickDate} onClose={() => setPicker(undefined)}
      returnFocus={picker === 'start' ? startRef : endRef} /> : null}
    {picker === 'month' ? <MonthPicker month={month} onPick={value => { changeMonth(value); setPicker(undefined); }} onClose={() => setPicker(undefined)} returnFocus={monthRef} /> : null}
    <AddEntryModal recorder={recorder} />
  </View>;
}

function Amount({ label, amount, kind }: { label: string; amount: string; kind?: Direction }) {
  const { palette } = useSettingsAppearance();
  const color = kind === 'income' ? palette.success : kind === 'expense' ? palette.danger : palette.text;
  return <View style={styles.amountRow}><Text style={[ui.caption, { color: palette.textSecondary }]}>{label}</Text>
    <Text selectable accessibilityLabel={`${label}${amount}元`} accessibilityHint="人民币精确金额，可选择文字读取" style={[styles.amount, { color }]}>¥{amount}</Text>
  </View>;
}
function MonthPicker({ month, onPick, onClose, returnFocus }: {
  month: string; onPick: (value: string) => void; onClose: () => void; returnFocus: React.RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const [year, setYear] = useState(month.slice(0, 4));
  const valid = /^[1-9][0-9]{3}$/.test(year);
  return <Sheet visible title="选择月份" onClose={onClose} returnFocus={returnFocus}>
    <Field label="年份（1000—9999）" value={year} onChangeText={setYear} keyboardType="number-pad" maxLength={4} error={valid ? undefined : '请输入 1000 至 9999 年'} />
    <View style={styles.months}>{Array.from({ length: 12 }, (_, i) => <View key={i} style={styles.monthChoice}>
      <Button title={`${i + 1}月`} secondary disabled={!valid} onPress={() => onPick(`${year}-${String(i + 1).padStart(2, '0')}`)} />
    </View>)}</View>
    <Button title="取消" secondary onPress={onClose} />
  </Sheet>;
}
const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.md, gap: spacing.md, maxWidth: 620, width: '100%', alignSelf: 'center' },
  fields: { gap: spacing.sm },
  totals: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  total: { flexGrow: 1, flexBasis: 90, minWidth: 0 },
  totalWide: { flexBasis: '100%' },
  amountRow: { gap: spacing.xs },
  amount: { fontFamily: font, fontSize: typography.headline, fontWeight: '800', flexShrink: 1 },
  months: { flexDirection: 'row', flexWrap: 'wrap' },
  monthChoice: { width: '33.333%', padding: spacing.xs, borderRadius: radius.sm },
});
