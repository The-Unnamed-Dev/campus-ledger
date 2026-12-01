import { useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Button, ui } from '../../components/AccountUI';
import { Icon } from '../../components/Icon';
import { Segmented } from '../../components/HomeParts';
import { Sheet } from '../../components/Sheet';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { font, radius, spacing, typography } from '../../theme/tokens';
import { CategoryPickerSheet, DatePickerSheet, NewCategorySheet } from './LedgerSheets';
import type { CategoryEditorActions } from './customCategory';
import type { Category } from './ledgerApi';
import { LEDGER_RANGE_OPTIONS } from './ledgerFormat';
import { DEFAULT_LEDGER_FILTERS, type LedgerFilters } from './useLedgerFilters';

const PICKER_ORDER = ['餐饮', '生活', '出行', '学习', '娱乐', '其他', '生活费', '兼职', '退款'];
type Target = 'from' | 'to' | 'category' | 'newCategory';
const DATE_LABELS = { from: '起始日期', to: '结束日期' };

export function LedgerFilterSheet({
  filters, categories, categoryActions, onCategoryCreated, onCategoryReload,
  date, onCalendar, onApply, onClose, returnFocus,
}: {
  filters: LedgerFilters;
  categories: Category[];
  categoryActions: CategoryEditorActions;
  onCategoryCreated: (category: Category) => void;
  onCategoryReload: () => void;
  date?: string;
  onCalendar?: () => void;
  onApply: (value: LedgerFilters) => void;
  onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { palette } = useSettingsAppearance();
  const { width, fontScale } = useWindowDimensions();
  const stackDates = width / fontScale < 310;
  const [draft, setDraft] = useState(filters);
  const [target, setTarget] = useState<Target>();
  const fromRef = useRef<ComponentRef<typeof Pressable>>(null);
  const toRef = useRef<ComponentRef<typeof Pressable>>(null);
  const categoryRef = useRef<ComponentRef<typeof Pressable>>(null);
  const { range, custom, direction, categoryId } = draft;
  const selectedCategory = categories.find(category => category.id === categoryId);
  const activeCategory = categoryId === null ? '未分类' : selectedCategory?.name ?? '全部分类';
  const seen = new Set<string>();
  const pickerList = categories.filter(category => {
    if (direction !== 'all' && category.direction !== direction) return false;
    if (selectedCategory?.name === category.name && selectedCategory.id !== category.id) return false;
    if (seen.has(category.name)) return false;
    seen.add(category.name);
    return true;
  }).sort((a, b) => {
    const ai = PICKER_ORDER.indexOf(a.name);
    const bi = PICKER_ORDER.indexOf(b.name);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
  });

  const fieldTone = { backgroundColor: palette.backgroundDeep, borderColor: palette.border };
  const dateField = (field: 'from' | 'to', ref: typeof fromRef) => (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={`${DATE_LABELS[field]} ${custom[field] ?? '未选择'}`}
      accessibilityHint="打开日期选择器"
      onPress={() => setTarget(field)}
      style={[styles.field, fieldTone, !stackDates && styles.dateField]}
    >
      <View style={styles.fieldCopy}>
        <Text style={[styles.label, { color: palette.textSecondary }]}>{DATE_LABELS[field]}</Text>
        <Text style={[styles.value, { color: palette.text }]}>{custom[field] ?? '选择日期'}</Text>
      </View>
      <Icon name="calendar" size={18} color={palette.textSecondary} />
    </Pressable>
  );

  const apply = () => {
    onApply(categoryId != null && !selectedCategory ? { ...draft, categoryId: undefined } : draft);
  };

  return (
    <>
      <Sheet visible title="筛选账单" height={date ? undefined : '62%'} onClose={onClose} returnFocus={returnFocus} footer={
        <View style={styles.footer}>
          <Button title="重置" secondary grow onPress={() => setDraft(DEFAULT_LEDGER_FILTERS)} />
          <Button title="应用筛选" grow onPress={apply} />
        </View>
      }>
        <View style={styles.fieldset}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.label, { color: palette.textSecondary }]}>时间段</Text>
            {onCalendar ? (
              <Pressable accessibilityRole="button" onPress={onCalendar}
                style={({ pressed }) => [ui.textAction, pressed && ui.disabled]}>
                <Text style={[ui.textActionLabel, { color: palette.primary }]}>查看日历</Text>
              </Pressable>
            ) : null}
          </View>
          {date ? <Text style={[styles.value, { color: palette.text }]}>{date}</Text> : (
            <Segmented small label="时间段" options={LEDGER_RANGE_OPTIONS}
              value={range} onChange={value => setDraft(current => ({ ...current, range: value }))} />
          )}
          {!date && range === 'custom' ? (
            <View style={[styles.dateRow, stackDates && styles.dateRowStacked]}>
              {dateField('from', fromRef)}
              {dateField('to', toRef)}
            </View>
          ) : null}
        </View>
        <View style={styles.fieldset}>
          <Text style={[styles.label, { color: palette.textSecondary }]}>收支类型</Text>
          <Segmented small label="收支类型" options={[
            { value: 'all', label: '全部' }, { value: 'expense', label: '支出' }, { value: 'income', label: '收入' },
          ]} value={direction} onChange={value => setDraft(current => ({
            ...current,
            direction: value,
            categoryId: current.categoryId != null && value !== 'all' && selectedCategory?.direction !== value
              ? undefined : current.categoryId,
          }))} />
        </View>
        <View style={styles.fieldset}>
          <Text style={[styles.label, { color: palette.textSecondary }]}>分类</Text>
          <Pressable ref={categoryRef} accessibilityRole="button" accessibilityLabel={`分类 ${activeCategory}`}
            accessibilityHint="打开分类选择器" onPress={() => setTarget('category')}
            style={[styles.field, fieldTone]}>
            <Text style={[styles.value, styles.fieldCopy, { color: palette.text }]}>{activeCategory}</Text>
            <Icon name="down" size={18} color={palette.textSecondary} />
          </Pressable>
        </View>
      </Sheet>
      {target === 'category' ? (
        <CategoryPickerSheet visible categories={pickerList} value={categoryId} returnFocus={categoryRef}
          onPick={id => setDraft(current => ({ ...current, categoryId: id }))} onClose={() => setTarget(undefined)}
          onCreate={() => setTarget('newCategory')} />
      ) : null}
      {target === 'newCategory' ? (
        <NewCategorySheet visible direction={direction === 'all' ? 'expense' : direction} chooseDirection={direction === 'all'}
          categories={categories} actions={categoryActions} returnFocus={categoryRef}
          onClose={unconfirmed => { if (unconfirmed) onCategoryReload(); setTarget('category'); }}
          onCreated={category => {
            onCategoryCreated(category);
            setDraft(current => ({ ...current, categoryId: category.id }));
            setTarget(undefined);
          }} />
      ) : null}
      {target === 'from' || target === 'to' ? (
        <DatePickerSheet visible title={`选择${DATE_LABELS[target]}`} value={custom[target]}
          min={target === 'to' ? custom.from : undefined} max={target === 'from' ? custom.to : undefined}
          allowClear returnFocus={target === 'from' ? fromRef : toRef}
          onPick={value => setDraft(current => ({ ...current, custom: { ...current.custom, [target]: value ?? undefined } }))}
          onClose={() => setTarget(undefined)} />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  fieldset: { gap: spacing.sm },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' },
  dateRow: { flexDirection: 'row', gap: spacing.sm },
  dateRowStacked: { flexDirection: 'column' },
  field: {
    minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    gap: spacing.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.sm,
    borderRadius: radius.md, borderWidth: 1,
  },
  dateField: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
  fieldCopy: { flexShrink: 1, gap: spacing.xs },
  label: { fontFamily: font, fontSize: typography.label },
  value: { fontFamily: font, fontSize: typography.form },
  footer: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
