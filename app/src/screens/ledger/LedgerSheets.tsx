import { ComponentRef, RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ImageSourcePropType } from 'react-native';
import Animated from 'react-native-reanimated';
import { MotionPressable, useModalMotion } from '../../motion/primitives';
import { useMotionReduced } from '../../motion/MotionProvider';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import foodMascot from '../../assets/category-mascots/food-mascot-original.png';
import shoppingMascot from '../../assets/category-mascots/shopping-mascot.png';
import transportMascot from '../../assets/category-mascots/transport-mascot.png';
import studyMascot from '../../assets/category-mascots/study-mascot-original.png';
import entertainmentMascot from '../../assets/category-mascots/entertainment-mascot.png';
import otherExpenseMascot from '../../assets/category-mascots/other-expense-mascot.png';
import livingAllowanceMascot from '../../assets/category-mascots/living-allowance-mascot.png';
import partTimeMascot from '../../assets/category-mascots/part-time-mascot-v2.png';
import refundMascot from '../../assets/category-mascots/refund-mascot.png';
import otherIncomeMascot from '../../assets/category-mascots/other-income-mascot.png';
import customDefaultMascot from '../../assets/category-mascots/custom-default-mascot.png';
import { Button, Feedback, Field, Panel } from '../../components/AccountUI';
import { Segmented, Toast } from '../../components/HomeParts';
import { Icon } from '../../components/Icon';
import { PickerOption } from '../../components/PickerOption';
import { Sheet } from '../../components/Sheet';
import { ConfirmationSheet } from '../../components/ConfirmationSheet';
import { useReminderGate } from '../../reminders/presentationGate';
import { useSettingsAppearance, type SettingsPalette } from '../../theme/settingsAppearance';
import { font, radius, spacing, typography } from '../../theme/tokens';
import { formatYuan } from '../../budgets/budget';
import {
  SCENE_LABELS, WEEK_HEADERS, calendarCells, dateTitle, monthTitle, shiftMonth, shiftYear,
  localDate, validateAmount, sourceDetailText, type Direction, type Scene,
} from './ledgerFormat';
import type { Category, CategoryIcon, InstallmentPeriod } from './ledgerApi';
import { installmentsEnabled, validateInstallmentAmount } from './installment';
import { useInstallment } from './useInstallment';
import {
  CATEGORY_NAME_MAX, CUSTOM_ICONS, categoryName, categoryNameError, type CategoryEditorActions,
} from './customCategory';

const HOUSING_ART = {
  color: '#d99a3a',
  paths: ['M4 11l8-6.5 8 6.5v8.5a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z'],
};

// 预置分类的底色和线稿来自 PRD Demo。
const CATEGORY_ART: Record<string, { color: string; paths: string[] }> = {
  餐饮: {
    color: '#e8804a',
    paths: ['M4 11h16a8 8 0 0 1-16 0z',
      'M8 7.5c0-1 1-1.4 1-2.5M12 7.5c0-1 1-1.4 1-2.5M16 7.5c0-1 1-1.4 1-2.5'],
  },
  生活: { color: '#3fae99', paths: ['M6 8h12l-1 12H7z', 'M9 8a3 3 0 0 1 6 0'] },
  出行: {
    color: '#4b8ff0',
    paths: ['M5 7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z',
      'M5 11h14M8 20v-3M16 20v-3'],
  },
  学习: {
    color: '#8b6fe0',
    paths: ['M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z',
      'M4 20.5A2.5 2.5 0 0 1 6.5 18H20v3H6.5'],
  },
  娱乐: {
    color: '#de5d98',
    paths: ['M8 8h8a5 5 0 0 1 0 10H8A5 5 0 0 1 8 8z', 'M8 11v4M6 13h4',
      'M15.5 12h.01M17.5 14h.01'],
  },
  住房: HOUSING_ART,
  其他: { color: '#7f7cb6', paths: ['M6 12h.01M12 12h.01M18 12h.01'] },
  生活费: {
    color: '#2f9d5c',
    paths: ['M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16z', 'M9 8.5l3 3.5 3-3.5M12 12v5M9.5 13.5h5'],
  },
  兼职: { color: '#c9952a', paths: ['M4 7h16v12H4z', 'M9 7V5h6v2M4 12h16'] },
  退款: { color: '#2f9d5c', paths: ['M20 7H9.5a5 5 0 0 0 0 10H12M8 3L4 7l4 4'] },
};
const ICON_TO_NAME: Record<string, string> = {
  food: '餐饮', transport: '出行', shopping: '生活', study: '学习',
  entertainment: '娱乐', housing: '住房', health: '其他', salary: '生活费',
  scholarship: '学习', gift: '其他', other: '其他',
};
// 照搬 PRD Demo quest.js 的 CUSTOM_IC：自定义分类按所选图标（#38 CategoryIcon）显示（PRD §10）。
const CUSTOM_ART: Record<string, { color: string; paths: string[] }> = {
  food: { color: '#c9773f', paths: CATEGORY_ART['餐饮'].paths },
  transport: { color: '#3f9fc4', paths: CATEGORY_ART['出行'].paths },
  shopping: { color: '#c46ad6', paths: CATEGORY_ART['生活'].paths },
  study: { color: '#6f7ff0', paths: CATEGORY_ART['学习'].paths },
  entertainment: { color: '#e0566b', paths: CATEGORY_ART['娱乐'].paths },
  housing: HOUSING_ART,
  health: {
    color: '#45b36b',
    paths: ['M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z', 'M12 9.5v5M9.5 12h5'],
  },
  salary: { color: '#2f9d5c', paths: CATEGORY_ART['生活费'].paths },
  scholarship: {
    color: '#e5a934',
    paths: ['M3 9.5L12 5l9 4.5-9 4.5z', 'M7 11.5v4c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5v-4M21 9.5v5'],
  },
  gift: {
    color: '#d9637f',
    paths: ['M5.5 9h13a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-8A1.5 1.5 0 0 1 5.5 9z',
      'M3 9h18M12 9v11M12 9c-1.5-3-5-4-5-1.5S10 9 12 9zM12 9c1.5-3 5-4 5-1.5S14 9 12 9z'],
  },
  other: { color: '#7f7cb6', paths: CATEGORY_ART['其他'].paths },
};

const PRESET_MASCOTS: Record<Direction, Partial<Record<string, ImageSourcePropType>>> = {
  expense: { 餐饮: foodMascot, 生活: shoppingMascot, 出行: transportMascot, 学习: studyMascot,
    娱乐: entertainmentMascot, 其他: otherExpenseMascot },
  income: { 生活费: livingAllowanceMascot, 兼职: partTimeMascot, 退款: refundMascot, 其他: otherIncomeMascot },
};
const LEGACY_MASCOT_NAMES: Record<Direction, Partial<Record<string, string>>> = {
  expense: { 购物: '生活', 交通: '出行' },
  income: { 其他收入: '其他' },
};
const CUSTOM_MASCOTS: Partial<Record<string, ImageSourcePropType>> = {
  food: foodMascot, transport: transportMascot, shopping: shoppingMascot, study: studyMascot,
  entertainment: entertainmentMascot, salary: livingAllowanceMascot, gift: otherIncomeMascot,
};

type ArtCategory = Pick<Category, 'name' | 'icon'> & { isPreset?: boolean };

function categoryArt(category?: ArtCategory | null) {
  if (category) {
    if (category.isPreset === false && CUSTOM_ART[category.icon]) return CUSTOM_ART[category.icon];
    const byName = CATEGORY_ART[category.name];
    if (byName) return byName;
    const byIcon = CATEGORY_ART[ICON_TO_NAME[category.icon]];
    if (byIcon) return byIcon;
  }
  return CATEGORY_ART['其他'];
}

export function categoryColor(category?: ArtCategory | null): string {
  return categoryArt(category).color;
}

export function CategoryBadge({ category, fallbackDirection = 'expense', size = 38 }: {
  category?: (ArtCategory & Pick<Category, 'direction'>) | null;
  fallbackDirection?: Direction;
  size?: number;
}) {
  const mascot = category?.isPreset === false ? CUSTOM_MASCOTS[category.icon] ?? customDefaultMascot
    : category ? PRESET_MASCOTS[category.direction][LEGACY_MASCOT_NAMES[category.direction][category.name] ?? category.name]
      : PRESET_MASCOTS[fallbackDirection]['其他'];
  return <ArtBadge art={categoryArt(category)} size={size} mascot={mascot} />;
}

/** 新建分类时的图标选项（与自定义分类显示一致）。 */
export function IconBadge({ icon, size = 34 }: { icon: string; size?: number }) {
  return <ArtBadge art={CUSTOM_ART[icon] ?? CUSTOM_ART.other} size={size} mascot={CUSTOM_MASCOTS[icon] ?? customDefaultMascot} />;
}

const badgeStyles = StyleSheet.create({
  badge: { alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  mascotClip: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
});

function ArtBadge({ art, size, mascot }: { art: { color: string; paths: string[] }; size: number; mascot?: ImageSourcePropType }) {
  return (
    <View
      style={[badgeStyles.badge, { width: size, height: size, backgroundColor: art.color }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {mascot === customDefaultMascot ? (
        <View style={[badgeStyles.mascotClip, { width: size * 0.8, height: size * 0.8, borderRadius: size * 0.4 }]}>
          <Image source={mascot} resizeMode="contain" resizeMethod="resize"
            accessibilityIgnoresInvertColors style={{ width: size, height: size }} />
        </View>
      ) : mascot ? (
        <Image source={mascot} resizeMode="contain" resizeMethod="resize"
          accessibilityIgnoresInvertColors style={{ width: size, height: size }} />
      ) : (
        <Svg width={size * 0.55} height={size * 0.55} viewBox="0 0 24 24">
          {art.paths.map((d, index) => (
            <Path
              key={index}
              d={d}
              fill="none"
              stroke="#fff"
              strokeWidth={1.9}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
        </Svg>
      )}
    </View>
  );
}

const CAT_GAP = 4;
const CAT_COLUMNS = 5;

const PAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'];
const CATEGORY_ORDER = ['餐饮', '生活', '出行', '学习', '娱乐', '其他', '生活费', '兼职', '退款'];

// 预置分类按 PRD 顺序在前；自定义分类保持服务端的创建顺序排在其后（PRD §10：新分类出现在“自定义”之前）。
// 不按名称给自定义分类排位，避免与预置同名的自定义分类（如收入方向的“出行”）插到预置分类中间。
function categoryRank(category: Category): number {
  if (category.isPreset === false) return 99;
  const index = CATEGORY_ORDER.indexOf(category.name);
  return index < 0 ? 98 : index;
}

function sortCategories(list: Category[]): Category[] {
  return [...list].sort((a, b) => categoryRank(a) - categoryRank(b));
}
const MIN_MONTH = '2000-01';
const MAX_MONTH = '2099-12';

function appendAmount(current: string, key: string): string {
  if (key === '⌫') return current.slice(0, -1);
  if (key === '.') return current.includes('.') ? current : `${current || '0'}.`;
  if (current.includes('.') && current.split('.')[1].length >= 2) return current;
  if (!current.includes('.') && current.replace('.', '').length >= 10) return current;
  return current === '0' ? key : `${current}${key}`;
}

export function NumberPad({ onKey, disabled = false }: { onKey: (key: string) => void; disabled?: boolean }) {
  const { styles } = useLedgerSheetTheme();
  return (
    <View style={styles.pad}>
      {PAD_KEYS.map(key => (
        <MotionPressable
          key={key}
          accessibilityRole="button"
          accessibilityLabel={key === '⌫' ? '删除' : key}
          accessibilityHint="输入金额"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onKey(key)}
          style={styles.padKey}
        >
          <Text style={styles.padText}>{key}</Text>
        </MotionPressable>
      ))}
    </View>
  );
}

export function DatePickerSheet({
  visible, title, value, min, max, allowClear = false, onPick, onClose, returnFocus, today = localDate(),
}: {
  visible: boolean;
  title: string;
  value?: string;
  min?: string;
  max?: string;
  allowClear?: boolean;
  allowToday?: boolean;
  today?: string;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
  onPick: (date: string | null) => void;
  onClose: () => void;
}) {
  const { appearance, palette, styles } = useLedgerSheetTheme();
  const arrow = [styles.calendarArrow, { backgroundColor: palette.surface }];
  const arrowText = [styles.calendarArrowText, { color: palette.primary }];
  const hint = [styles.hint, { color: palette.muted }];
  const minMonth = min && min.slice(0, 7) > MIN_MONTH ? min.slice(0, 7) : MIN_MONTH;
  const maxMonth = max && max.slice(0, 7) < MAX_MONTH ? max.slice(0, 7) : MAX_MONTH;
  const initial = (value ?? today).slice(0, 7);
  const initialMonth = initial < minMonth ? minMonth : initial > maxMonth ? maxMonth : initial;
  const [month, setMonth] = useState(initialMonth);
  useEffect(() => {
    if (visible) setMonth(initialMonth);
  }, [visible, initialMonth]);
  const go = (next: string) => setMonth(
    next < minMonth ? minMonth : next > maxMonth ? maxMonth : next,
  );
  const disabled = (date: string) =>
    date < '2000-01-01' || date > '2099-12-31' ||
    (min !== undefined && date < min) || (max !== undefined && date > max);
  return (
    <Sheet visible={visible} title={title} onClose={onClose} returnFocus={returnFocus}>
      <View style={styles.calendarHead}>
        <Pressable accessibilityRole="button" accessibilityLabel="上一年" accessibilityHint="切换到上一年" disabled={month === minMonth} accessibilityState={{ disabled: month === minMonth }} onPress={() => go(shiftYear(month, -1))} style={arrow}>
          <Text style={arrowText}>«</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="上个月" accessibilityHint="切换到上个月" disabled={month === minMonth} accessibilityState={{ disabled: month === minMonth }} onPress={() => go(shiftMonth(month, -1))} style={arrow}>
          <Text style={arrowText}>‹</Text>
        </Pressable>
        <Text accessibilityRole="header" style={[styles.calendarTitle, { color: palette.text }]}>{monthTitle(month)}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="下个月" accessibilityHint="切换到下个月" disabled={month === maxMonth} accessibilityState={{ disabled: month === maxMonth }} onPress={() => go(shiftMonth(month, 1))} style={arrow}>
          <Text style={arrowText}>›</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="下一年" accessibilityHint="切换到下一年" disabled={month === maxMonth} accessibilityState={{ disabled: month === maxMonth }} onPress={() => go(shiftYear(month, 1))} style={arrow}>
          <Text style={arrowText}>»</Text>
        </Pressable>
      </View>
      <View style={styles.calendarRow}>
        {WEEK_HEADERS.map(day => (
          <Text key={day} style={[styles.calendarWeek, { color: palette.muted }]}>{day}</Text>
        ))}
      </View>
      <View style={styles.calendarGrid}>
        {calendarCells(month).map((date, index) => {
          if (!date) return <View key={`empty-${index}`} style={styles.calendarCell} />;
          const selected = date === value;
          const off = disabled(date);
          const isToday = date === today;
          return (
            <Pressable
              key={date}
              disabled={off}
              accessibilityRole="button"
              accessibilityLabel={dateTitle(date)}
              accessibilityHint={off ? '该日期不可选' : '选择该日期'}
              accessibilityState={{ selected, disabled: off }}
              onPress={() => { onPick(date); onClose(); }}
              style={styles.calendarCell}
            >
              <View style={[
                styles.calendarDay, selected && { backgroundColor: appearance === 'light' ? palette.primaryLow : palette.primary },
                isToday && !selected && [styles.calendarDayToday, { borderColor: palette.primary }], off && styles.calendarDayOff,
              ]}>
                <Text style={[
                  styles.calendarDayText, { color: palette.text },
                  selected && [styles.calendarDayTextSelected, { color: palette.onPrimary }],
                  off && { color: palette.muted },
                ]}>
                  {Number(date.slice(8))}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      {min !== undefined ? (
        <Text style={hint}>不能早于起始日期 {min}</Text>
      ) : null}
      {max !== undefined ? (
        <Text style={hint}>不能晚于结束日期 {max}</Text>
      ) : null}
      <View style={styles.rowButtons}>
        {allowClear ? <Button title="清除" secondary grow onPress={() => { onPick(null); onClose(); }} /> : null}
        <Button title="取消" secondary grow onPress={onClose} />
      </View>
    </Sheet>
  );
}

export function CategoryPickerSheet({
  visible, categories, value, onPick, onClose, onCreate, forEntry = false, returnFocus,
}: {
  visible: boolean;
  categories: Category[];
  value: string | null | undefined;
  onPick: (id: string | null | undefined) => void;
  onClose: () => void;
  onCreate?: () => void;
  forEntry?: boolean;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { styles, palette: colors } = useLedgerSheetTheme();
  const list = Array.isArray(categories) ? categories : [];
  return (
    <Sheet visible={visible} title="选择分类" onClose={onClose} returnFocus={returnFocus}>
      <View style={styles.optList}>
        <PickerOption label={forEntry ? '未分类' : '全部分类'}
          hint={forEntry ? '清除所选分类' : '清除分类筛选'}
          selected={value === (forEntry ? null : undefined)}
          onPress={() => { onPick(forEntry ? null : undefined); onClose(); }}
          leading={<View style={styles.optAllIcon}>
            <Icon name="search" size={18} color={colors.textSecondary} />
          </View>} />
        {list.map(category => (
          <PickerOption key={category.id} label={category.name} hint="选择该分类"
            selected={value === category.id} onPress={() => { onPick(category.id); onClose(); }}
            leading={<CategoryBadge category={category} size={32} />} />
        ))}
        {onCreate ? <PickerOption label="新建自定义分类" hint="打开新建分类面板" selected={false}
          onPress={onCreate} leading={<View style={styles.optAllIcon}>
            <Icon name="plus" size={18} color={colors.primary} />
          </View>} /> : null}
      </View>
      <View style={styles.rowButtons}>
        <Button title="取消" secondary grow onPress={onClose} />
      </View>
    </Sheet>
  );
}

export interface DetailPayload {
  version: number;
  amount: string;
  occurredOn: string;
  categoryId: string | null;
  scene: Scene | null;
  merchant: string | null;
  note: string | null;
}

export function EntryDetailSheet({
  visible, entry, categories, categoryActions, onCategoryCreated, onCategoryReload,
  busy = false, error = '', onClose, onSave, onDelete,
}: {
  visible: boolean;
  entry: {
    id: string; direction: Direction; amount: string; occurredOn: string;
    categoryId: string | null; scene: Scene | null; merchant: string | null;
    note: string | null; version: number; source: 'manual' | 'wechat';
    installment?: InstallmentPeriod | null;
  };
  categories: Category[];
  categoryActions: CategoryEditorActions;
  onCategoryCreated: (category: Category) => void;
  onCategoryReload: () => void;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSave: (payload: DetailPayload) => void;
  onDelete: () => void;
}) {
  const { styles, palette: colors } = useLedgerSheetTheme();
  const [amount, setAmount] = useState(entry.amount);
  const [occurredOn, setOccurredOn] = useState(entry.occurredOn);
  const [categoryId, setCategoryId] = useState(entry.categoryId);
  const [scene, setScene] = useState<Scene | null>(entry.scene);
  const [merchant, setMerchant] = useState(entry.merchant ?? '');
  const [note, setNote] = useState(entry.note ?? '');
  const [dateOpen, setDateOpen] = useState(false);
  const [creatingCategory, setCreatingCategory] = useState(false);
  const createCategoryTrigger = useRef<ComponentRef<typeof Pressable>>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    setAmount(entry.amount);
    setOccurredOn(entry.occurredOn);
    setCategoryId(entry.categoryId);
    setScene(entry.scene);
    setMerchant(entry.merchant ?? '');
    setNote(entry.note ?? '');
    setCreatingCategory(false);
    setMessage('');
  }, [entry]);

  const options = sortCategories((Array.isArray(categories) ? categories : [])
    .filter(category => category.direction === entry.direction));
  const submit = () => {
    const checked = validateAmount(amount);
    if (!checked.amount) {
      setMessage(checked.error ?? '金额无效');
      return;
    }
    setMessage('');
    onSave({
      version: entry.version,
      amount: checked.amount,
      occurredOn,
      categoryId,
      scene: entry.direction === 'expense' ? scene : null,
      merchant: merchant.trim() || null,
      note: note.trim() || null,
    });
  };

  return (
    <Sheet visible={visible} title="账目详情" onClose={onClose}>
      <Text style={styles.detailSub}>
        {entry.direction === 'expense' ? '支出' : '收入'}
        {entry.installment ? ` · 第 ${entry.installment.periodIndex}/${entry.installment.periodCount} 期` : ''}
      </Text>
      <View style={styles.detailButton}>
        <Text style={styles.fieldLabel}>来源</Text>
        <Text style={styles.detailButtonText}>{sourceDetailText(entry.source)}</Text>
      </View>
      <Text style={styles.fieldLabel}>金额（元）</Text>
      <View style={styles.amtEdit}>
        <Text style={styles.amountSign}>{entry.direction === 'expense' ? '−¥' : '+¥'}</Text>
        <TextInput
          accessibilityLabel="金额（元）"
          accessibilityHint="输入账目金额"
          style={styles.amtInput}
          value={amount}
          onChangeText={setAmount}
          keyboardType="decimal-pad"
          maxLength={13}
          placeholder="0.00"
          placeholderTextColor={colors.muted}
        />
      </View>
      <View style={styles.dfield}>
        <Text style={styles.fieldLabel}>日期</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`日期 ${dateTitle(occurredOn, null)}`}
          accessibilityHint="打开日期选择器"
          onPress={() => setDateOpen(true)}
          style={styles.detailButton}
        >
          <Text style={styles.detailButtonText}>{dateTitle(occurredOn, null)}</Text>
          <Text style={styles.detailButtonHint}>修改日期</Text>
        </Pressable>
      </View>
      <Text style={styles.fieldLabel}>分类</Text>
      <View style={styles.chips}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="未分类"
          accessibilityHint="设为未分类"
          accessibilityState={{ selected: categoryId === null }}
          onPress={() => setCategoryId(null)}
          style={[styles.chip, categoryId === null && styles.chipSelected]}
        >
          <Text style={[styles.chipText, categoryId === null && styles.chipTextSelected]}>未分类</Text>
        </Pressable>
        {options.map(category => {
          const selected = categoryId === category.id;
          return (
            <Pressable
              key={category.id}
              accessibilityRole="button"
              accessibilityLabel={category.name}
              accessibilityHint="选择该分类"
              accessibilityState={{ selected }}
              onPress={() => setCategoryId(category.id)}
              style={[styles.chip, selected && styles.chipSelected]}
            >
              <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{category.name}</Text>
            </Pressable>
          );
        })}
        <Pressable ref={createCategoryTrigger} accessibilityRole="button" disabled={busy}
          accessibilityLabel="新建自定义分类" accessibilityHint="打开分类编辑表单"
          onPress={() => setCreatingCategory(true)} style={styles.chip}>
          <Icon name="plus" size={16} color={colors.primary} />
          <Text style={styles.chipText}>自定义</Text>
        </Pressable>
      </View>
      {entry.direction === 'expense' ? (
        <>
          <Text style={styles.fieldLabel}>餐饮场景</Text>
          <View style={styles.chips}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="无场景"
              accessibilityHint="清除餐饮场景"
              accessibilityState={{ selected: scene === null }}
              onPress={() => setScene(null)}
              style={[styles.chip, scene === null && styles.chipSelected]}
            >
              <Text style={[styles.chipText, scene === null && styles.chipTextSelected]}>无</Text>
            </Pressable>
            {(Object.keys(SCENE_LABELS) as Scene[]).map(key => {
              const selected = scene === key;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={SCENE_LABELS[key]}
                  accessibilityHint="选择该餐饮场景"
                  accessibilityState={{ selected }}
                  onPress={() => setScene(key)}
                  style={[styles.chip, selected && styles.chipSelected]}
                >
                  <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{SCENE_LABELS[key]}</Text>
                </Pressable>
              );
            })}
          </View>
        </>
      ) : null}
      <Field label="商户" value={merchant} onChangeText={setMerchant} maxLength={200} placeholder="例如 三食堂" />
      <Field label="备注" value={note} onChangeText={setNote} maxLength={200} placeholder="补充说明（可选）" />
      <Feedback text={message || error} error={Boolean(message || error)} />
      <View style={styles.rowButtons}>
        <Button title="取消" secondary grow onPress={onClose} disabled={busy} />
        <Button title="保存" grow onPress={submit} busy={busy} />
      </View>
      <Button title="删除账目" danger onPress={onDelete} disabled={busy} />
      <DatePickerSheet
        visible={dateOpen}
        title="选择账目日期"
        value={occurredOn}
        onPick={date => { if (date) setOccurredOn(date); }}
        onClose={() => setDateOpen(false)}
      />
      {visible && creatingCategory ? <NewCategorySheet
        visible direction={entry.direction} categories={categories} actions={categoryActions}
        returnFocus={createCategoryTrigger}
        onClose={unconfirmed => { setCreatingCategory(false); if (unconfirmed) onCategoryReload(); }}
        onCreated={category => {
          onCategoryCreated(category);
          setCategoryId(category.id);
          setCreatingCategory(false);
        }}
      /> : null}
    </Sheet>
  );
}

export function DeleteConfirmSheet({
  visible, entry, busy = false, error = '', onCancel, onConfirm,
}: {
  visible: boolean;
  entry: { amount: string; merchant: string | null; note: string | null; occurredOn: string; direction: Direction };
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { styles } = useLedgerSheetTheme();
  const object = entry.merchant?.trim() || entry.note?.trim() || '未填写对象';
  return (
    <Sheet visible={visible} title="删除这笔账目？" onClose={onCancel} closable={!busy}>
      <Text style={styles.deleteAmount}>{entry.direction === 'expense' ? '−' : '+'}{formatYuan(entry.amount)}</Text>
      <Text style={styles.deleteObject}>{object} · {dateTitle(entry.occurredOn)}</Text>
      <Text style={styles.hint}>删除后将从账单、统计和预算中移除，且无法恢复。</Text>
      <Feedback text={error} error={Boolean(error)} />
      <View style={styles.rowButtons}>
        <Button title="保留账目" secondary grow onPress={onCancel} disabled={busy} />
        <Button title="确认删除" danger grow onPress={onConfirm} busy={busy} />
      </View>
    </Sheet>
  );
}

import type { AddPayload } from './addEntry';

export type { AddPayload };

/** PRD §10 新建自定义分类：名称 1～4 个字 + 内置图标，方向跟随记一笔。 */
export function NewCategorySheet({ visible, direction, chooseDirection = false, categories, actions, onClose, onCreated, returnFocus }: {
  visible: boolean;
  direction: Direction;
  chooseDirection?: boolean;
  categories: Category[];
  actions: CategoryEditorActions;
  /** unconfirmed：期间有过结果未确认的提交，调用方应重新读取分类。 */
  onClose: (unconfirmed: boolean) => void;
  onCreated: (category: Category) => void;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { styles } = useLedgerSheetTheme();
  const [chosenDirection, setChosenDirection] = useState(direction);
  const activeDirection = chooseDirection ? chosenDirection : direction;
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<CategoryIcon>('other');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setChosenDirection(direction);
    setName('');
    setIcon('other');
    setError('');
    setBusy(false);
    setUnconfirmed(false);
  }, [visible, direction]);

  const add = async () => {
    if (busy) return;
    const invalid = categoryNameError(name, activeDirection, categories);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError('');
    const outcome = await actions.create({ name: categoryName(name), icon, direction: activeDirection });
    setBusy(false);
    if (outcome.ok) {
      onCreated(outcome.category);
      return;
    }
    if (outcome.unknown) setUnconfirmed(true);
    setError(outcome.message);
  };

  return (
    <Sheet
      visible={visible}
      title={chooseDirection ? '新建自定义分类' : `新建${direction === 'expense' ? '支出' : '收入'}分类`}
      onClose={() => onClose(unconfirmed)}
      closable={!busy}
      returnFocus={returnFocus}
    >
      {chooseDirection ? <Segmented<Direction> label="收支类型" disabled={busy} value={activeDirection}
        options={[{ value: 'expense', label: '支出' }, { value: 'income', label: '收入' }]}
        onChange={value => { setChosenDirection(value); setError(''); }} /> : null}
      <Field
        label="名称"
        value={name}
        onChangeText={value => { setName(value); setError(''); }}
        maxLength={CATEGORY_NAME_MAX}
        placeholder={`最多 ${CATEGORY_NAME_MAX} 个字，例如：奶茶`}
        editable={!busy}
      />
      <Text style={styles.fieldLabel}>图标</Text>
      <View style={styles.iconGrid} accessibilityRole="radiogroup" accessibilityLabel="图标" accessibilityHint="为新分类选择一个图标">
        {CUSTOM_ICONS.map(option => {
          const selected = icon === option.icon;
          return (
            <Pressable
              key={option.icon}
              accessibilityRole="radio"
              accessibilityLabel={`图标：${option.label}`}
              accessibilityHint="选择该图标"
              accessibilityState={{ selected, disabled: busy }}
              onPress={() => { if (!busy) { setIcon(option.icon); setError(''); } }}
              style={[styles.iconCell, selected && styles.catCellSelected]}
            >
              <IconBadge icon={option.icon} size={32} />
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.hint}>新分类会出现在记一笔、账目详情、账单筛选和分类统计中；长按自定义分类可删除。</Text>
      <Feedback text={error} error={Boolean(error)} />
      <View style={styles.rowButtons}>
        <Button title="取消" secondary grow onPress={() => onClose(unconfirmed)} disabled={busy} />
        <Button title="添加" grow onPress={() => { add().catch(() => undefined); }} busy={busy} />
      </View>
    </Sheet>
  );
}

/**
 * PRD §10 长按删除自定义分类：先读该分类的账目笔数，
 * 有账目只提示不能删除（不提供自动迁移），没有账目再确认删除。
 */
export function DeleteCategorySheet({ category, actions, onClose, onDeleted }: {
  category: Category | null;
  actions: CategoryEditorActions;
  onClose: (unconfirmed: boolean) => void;
  onDeleted: (category: Category) => void;
}) {
  const { styles } = useLedgerSheetTheme();
  const [phase, setPhase] = useState<'checking' | 'confirm' | 'blocked'>('checking');
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);

  useEffect(() => {
    if (!category) return;
    let active = true;
    setPhase('checking');
    setCount(null);
    setError('');
    setBusy(false);
    setUnconfirmed(false);
    actions.count(category.id).then(total => {
      if (!active) return;
      // 读不到笔数时仍进入确认；若确有账目，服务端会拒绝删除并在下一步提示。
      setCount(total);
      setPhase(total !== null && total > 0 ? 'blocked' : 'confirm');
    }).catch(() => { if (active) setPhase('confirm'); });
    return () => { active = false; };
    // actions 每次渲染都是新对象，只在换分类时重新读取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category]);

  const remove = async () => {
    if (!category || busy) return;
    setBusy(true);
    setError('');
    const outcome = await actions.remove(category);
    setBusy(false);
    if (outcome.ok) {
      onDeleted(category);
      return;
    }
    if (outcome.inUse) {
      setCount(outcome.inUse.count);
      setPhase('blocked');
      return;
    }
    if (outcome.unknown) setUnconfirmed(true);
    setError(outcome.message);
  };

  const name = category?.name ?? '';
  const close = () => onClose(unconfirmed);
  if (phase === 'blocked') {
    return (
      <Sheet visible={Boolean(category)} title={`不能删除“${name}”`} onClose={close}>
        <Text style={styles.sheetText}>
          {count !== null ? `该分类下还有 ${count} 笔账目。` : '该分类下还有账目。'}
          可先在账目详情中把这些账目改到其他分类，再删除。
        </Text>
        <View style={styles.rowButtons}>
          <Button title="知道了" grow onPress={close} />
        </View>
      </Sheet>
    );
  }
  return (
    <Sheet visible={Boolean(category)} title={`删除分类“${name}”？`} onClose={close} closable={!busy}>
      <Text style={styles.sheetText}>
        {phase === 'checking' ? '正在确认该分类下有没有账目…' : '删除后，记一笔、账目详情和账单筛选中不再显示该分类。'}
      </Text>
      <Feedback text={error} error={Boolean(error)} />
      <View style={styles.rowButtons}>
        <Button title="保留" secondary grow onPress={close} disabled={busy} />
        <Button
          title="删除"
          danger
          grow
          onPress={() => { remove().catch(() => undefined); }}
          busy={busy}
          disabled={phase === 'checking'}
        />
      </View>
    </Sheet>
  );
}

export function AddEntrySheet({
  visible, categories, categoryStatus = 'ready', onRetryCategories, busy = false, error = '',
  pending, onClose, onSave, onRetry, onAbandon, categoryActions, onInstallmentSaved, onPresenceChange,
}: {
  visible: boolean;
  onPresenceChange?: (present: boolean) => void;
  categories: Category[];
  categoryStatus?: 'loading' | 'ready' | 'error';
  onRetryCategories?: () => void;
  busy?: boolean;
  error?: string;
  /** 结果未确认或冲突的原操作：表单锁定为原值，只能重试原操作或放弃。 */
  pending?: { kind: 'pending' | 'conflict'; message: string; payload: AddPayload };
  onClose: () => void;
  onSave: (payload: AddPayload) => void;
  onRetry?: () => void;
  onAbandon?: () => void;
  /** 自定义分类新建/删除（PRD §10）；未提供时“自定义”只提示尚未接入。 */
  categoryActions?: CategoryEditorActions;
  onInstallmentSaved?: () => void;
}) {
  const { styles, palette: colors, appearance } = useLedgerSheetTheme();
  const { present, panelStyle, onShow } = useModalMotion(visible);
  useEffect(() => { onPresenceChange?.(present); }, [onPresenceChange, present]);
  const reduced = useMotionReduced();
  const [direction, setDirection] = useState<Direction>('expense');
  const [amount, setAmount] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [merchant, setMerchant] = useState('');
  const [note, setNote] = useState('');
  const [scene, setScene] = useState<Scene | null>(null);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Category | null>(null);
  const [installmentOpen, setInstallmentOpen] = useState(false);
  const installmentOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const [rowHeight, setRowHeight] = useState(0);
  const gridRef = useRef<ComponentRef<typeof ScrollView>>(null);
  // 新建后新分类排在“自定义”之前、即分类区末尾：内容高度更新后滚到底，使其可见（PRD §10）。
  const revealCreated = useRef(false);
  const locked = Boolean(pending);
  // 与共用 Sheet 一致：退出动画结束、记一笔完全移除后才放行提醒浮层。
  useReminderGate('overlay', present);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  const lockedPayload = pending?.payload;

  useEffect(() => {
    if (!visible) {
      setInstallmentOpen(false);
      return;
    }
    setDirection(lockedPayload?.direction ?? 'expense');
    setAmount(lockedPayload?.amount ?? '');
    setCategoryId(lockedPayload?.categoryId ?? null);
    setMerchant(lockedPayload?.merchant ?? '');
    setNote(lockedPayload?.note ?? '');
    setScene(lockedPayload?.scene ?? null);
    setMessage('');
    setNotice('');
    setCreating(false);
    setDeleting(null);
  }, [visible, lockedPayload]);

  const options = sortCategories((Array.isArray(categories) ? categories : [])
    .filter(category => category.direction === direction));
  const diningId = options.find(category => category.name === '餐饮')?.id;
  const sceneVisible = direction === 'expense' && categoryId !== null && diningId === categoryId;
  const pickCategory = (id: string) => {
    if (locked) return;
    setNotice('');
    // 再点一次已选分类即取消，回到未分类。
    setCategoryId(current => (current === id ? null : id));
  };
  const submit = () => {
    if (locked) return;
    const checked = validateAmount(amount);
    if (!checked.amount) {
      setMessage(checked.error ?? '金额无效');
      return;
    }
    setMessage('');
    onSave({
      amount: checked.amount,
      direction,
      categoryId,
      merchant: merchant.trim() || null,
      note: note.trim() || null,
      scene: sceneVisible ? scene : null,
    });
  };
  const feedback = message || error || pending?.message || '';
  const displayedAmount = formatYuan(amount || '0.00');
  // PRD §10：超过两行时分类区固定为两行半高，在区域内部滚动；“自定义”始终排在最后。
  const rows = Math.ceil((options.length + 1) / CAT_COLUMNS);
  const gridMaxHeight = rows > 2 && rowHeight > 0
    ? spacing.sm + rowHeight * 2.5 + CAT_GAP * 2
    : undefined;
  const holdCategory = (category: Category) => {
    if (locked || !categoryActions) return;
    if (category.isPreset !== false) {
      setNotice('预置分类不能删除，长按自定义分类可删除。');
      return;
    }
    setNotice('');
    setDeleting(category);
  };
  const openCreate = () => {
    if (locked) return;
    if (!categoryActions) {
      setMessage('自定义分类暂未接入');
      return;
    }
    setNotice('');
    setCreating(true);
  };
  // 新分类可能在 onCreated 之前就已渲染（列表先由 useAddEntry 更新），也可能之后才渲染：
  // 两条路径谁先到谁滚动一次。
  const revealNew = () => {
    if (!revealCreated.current) return;
    revealCreated.current = false;
    gridRef.current?.scrollToEnd({ animated: !reduced });
  };
  const closeEditor = (unconfirmed: boolean) => {
    setCreating(false);
    setDeleting(null);
    if (unconfirmed) onRetryCategories?.();
  };

  return (
    <Modal onShow={onShow} visible={present} transparent animationType="none" onRequestClose={onClose}>
      <Animated.View style={[styles.flex, panelStyle]} pointerEvents={visible ? 'auto' : 'none'} accessibilityElementsHidden={!visible} importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}>
      <LinearGradient colors={[colors.surface, colors.background, colors.backgroundDeep]} style={styles.recorder}>
        <SafeAreaView style={styles.flex} edges={['top', 'left', 'right', 'bottom']}>
          <ScrollView style={styles.flex} contentContainerStyle={styles.recorderContent} keyboardShouldPersistTaps="handled">
            <View style={styles.recTypeTabs}>
              {(['expense', 'income'] as Direction[]).map(value => {
                const selected = direction === value;
                return (
                  <MotionPressable
                    key={value}
                    accessibilityRole="button"
                    accessibilityLabel={value === 'expense' ? '支出' : '收入'}
                    accessibilityHint="切换收支类型"
                    accessibilityState={{ selected, disabled: locked }}
                    onPress={() => { if (locked) return; setDirection(value); setCategoryId(null); }}
                    style={[styles.recTypeTab,
                      selected && (value === 'expense' ? styles.recTypeExpense : styles.recTypeIncome)]}
                  >
                    <Text style={[styles.recTypeText, selected && styles.recTypeTextSelected]}>
                      {value === 'expense' ? '支出' : '收入'}
                    </Text>
                  </MotionPressable>
                );
              })}
            </View>
            {direction === 'expense' && onInstallmentSaved && installmentsEnabled() && !locked ? (
              <Button title="分期记账" ref={installmentOpener} secondary
                onPress={() => setInstallmentOpen(true)} disabled={busy} />
            ) : null}
            <Panel solid>
              <Text accessibilityLabel={`金额 ${displayedAmount}`} accessibilityHint="使用数字键盘修改金额"
                accessibilityLiveRegion="polite" style={styles.recorderAmount}>
                {displayedAmount}
              </Text>
            </Panel>
            <View>
              {/* 锁定（待确认原操作）时不提示分类状态，避免与“不要重新记一笔”冲突。 */}
              {!locked && categoryStatus === 'loading' && options.length === 0 ? (
                <Text style={styles.hint}>分类加载中…</Text>
              ) : null}
              {!locked && categoryStatus === 'error' ? (
                <View style={styles.catStatus}>
                  <Feedback
                    text={options.length > 0
                      ? '分类刷新失败，显示的可能不是最新分类'
                      : '分类读取失败，可以先不选分类直接保存'}
                    error
                  />
                  {onRetryCategories ? (
                    <Button title="重新读取分类" secondary onPress={onRetryCategories} />
                  ) : null}
                </View>
              ) : null}
              {!locked && categoryStatus === 'ready' && options.length === 0 ? (
                <Text style={styles.hint}>暂无{direction === 'expense' ? '支出' : '收入'}分类，可以不选分类直接保存</Text>
              ) : null}
              <ScrollView
                ref={gridRef}
                onContentSizeChange={revealNew}
                style={[styles.catScroll, gridMaxHeight !== undefined && { maxHeight: gridMaxHeight }]}
                contentContainerStyle={styles.catGrid}
                scrollEnabled={gridMaxHeight !== undefined}
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                accessibilityLabel="分类（可选）"
                accessibilityHint="分类较多时可在区域内上下滑动"
              >
                {options.map((category, index) => {
                  const selected = categoryId === category.id;
                  const custom = category.isPreset === false && Boolean(categoryActions);
                  return (
                    <MotionPressable
                      key={category.id}
                      accessibilityRole="button"
                      accessibilityLabel={custom ? `${category.name}（自定义）` : category.name}
                      accessibilityHint={`${selected ? '再点一次取消选择' : '选择该分类'}${custom ? '，长按可删除' : ''}`}
                      accessibilityState={{ selected, disabled: locked }}
                      accessibilityActions={custom ? [{ name: 'longpress', label: '删除分类' }] : undefined}
                      onAccessibilityAction={event => {
                        if (event.nativeEvent.actionName === 'longpress') holdCategory(category);
                      }}
                      onPress={() => pickCategory(category.id)}
                      onLongPress={() => holdCategory(category)}
                      delayLongPress={500}
                      onLayout={index === 0 ? event => setRowHeight(event.nativeEvent.layout.height) : undefined}
                      style={[styles.catCell, selected && styles.catCellSelected]}
                    >
                      <CategoryBadge category={category} size={34} />
                      <Text style={styles.catName} numberOfLines={1}>{category.name}</Text>
                    </MotionPressable>
                  );
                })}
                <MotionPressable
                  accessibilityRole="button"
                  accessibilityLabel="自定义分类"
                  accessibilityHint={categoryActions ? '新建一个分类' : '自定义分类尚未接入'}
                  accessibilityState={{ disabled: locked }}
                  onPress={openCreate}
                  style={styles.catCell}
                >
                  <View style={styles.customIcon}><Text style={styles.customPlus}>＋</Text></View>
                  <Text style={styles.catName}>自定义</Text>
                </MotionPressable>
              </ScrollView>
            </View>
            {sceneVisible ? (
              <View style={styles.tagRow}>
                <MotionPressable
                  accessibilityRole="button"
                  accessibilityLabel="无场景"
                  accessibilityHint="清除餐饮场景"
                  accessibilityState={{ selected: scene === null, disabled: locked }}
                  onPress={() => { if (!locked) setScene(null); }}
                  style={[styles.chip, scene === null && styles.chipSelected]}
                >
                  <Text style={[styles.chipText, scene === null && styles.chipTextSelected]}>无</Text>
                </MotionPressable>
                {(Object.keys(SCENE_LABELS) as Scene[]).map(key => {
                  const selected = scene === key;
                  return (
                    <MotionPressable
                      key={key}
                      accessibilityRole="button"
                      accessibilityLabel={SCENE_LABELS[key]}
                      accessibilityHint="选择该餐饮场景"
                      accessibilityState={{ selected, disabled: locked }}
                      onPress={() => { if (!locked) setScene(key); }}
                      style={[styles.chip, selected && styles.chipSelected]}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{SCENE_LABELS[key]}</Text>
                    </MotionPressable>
                  );
                })}
              </View>
            ) : null}
          </ScrollView>
          <ScrollView style={styles.recorderFooter} contentContainerStyle={styles.recorderFooterContent}
            keyboardShouldPersistTaps="handled">
            <View style={styles.twoCols}>
              <View style={styles.flexField}>
                <Field label="商户" value={merchant} onChangeText={setMerchant} editable={!locked} maxLength={200} placeholder="商户（可选）" />
              </View>
              <View style={styles.flexField}>
                <Field label="备注" value={note} onChangeText={setNote} editable={!locked} maxLength={200} placeholder="备注（可选）" />
              </View>
            </View>
            <NumberPad
              disabled={locked}
              onKey={key => { if (!locked) setAmount(current => appendAmount(current, key)); }}
            />
            <Feedback text={feedback} error={Boolean(feedback)} />
            {pending?.kind === 'pending' ? (
              <View style={styles.rowButtons}>
                <Button title="放弃，到账单核对" secondary grow onPress={() => onAbandon?.()} disabled={busy} />
                <Button title="重试原操作" grow onPress={() => onRetry?.()} busy={busy} />
              </View>
            ) : pending?.kind === 'conflict' ? (
              <View style={styles.rowButtons}>
                <Button title="知道了，到账单核对" grow onPress={() => onAbandon?.()} />
              </View>
            ) : (
              <View style={styles.rowButtons}>
                <Button title="取消" secondary grow onPress={onClose} disabled={busy} />
                <Button title="保存" grow onPress={submit} busy={busy} />
              </View>
            )}
          </ScrollView>
        </SafeAreaView>
        {/* 分类提示浮在面板上、不占布局，避免面板高度变化（PRD §10）；不拦截触摸。 */}
        <View pointerEvents="none" style={styles.recToast}>
          <Toast text={notice} colorScheme={appearance} includeBottomInset={false} />
        </View>
      </LinearGradient>
      </Animated.View>
      {categoryActions ? (
        <>
          <NewCategorySheet
            visible={creating}
            direction={direction}
            categories={Array.isArray(categories) ? categories : []}
            actions={categoryActions}
            onClose={closeEditor}
            onCreated={category => {
              setCreating(false);
              // 新分类自动选中（PRD §10）；餐饮场景只随“餐饮”提交，这里一并清掉。
              if (category.direction === direction) {
                setCategoryId(category.id);
                setScene(null);
                revealCreated.current = true;
                setTimeout(revealNew, 120);
              }
              setNotice(`已添加分类“${category.name}”。`);
            }}
          />
          <DeleteCategorySheet
            category={deleting}
            actions={categoryActions}
            onClose={closeEditor}
            onDeleted={category => {
              setDeleting(null);
              setCategoryId(current => (current === category.id ? null : current));
              setNotice(`已删除分类“${category.name}”。`);
            }}
          />
        </>
      ) : null}
      {visible && installmentOpen && onInstallmentSaved ? (
        <InstallmentSheet
          amount={amount}
          categoryId={categoryId}
          note={note}
          categories={options}
          categoryStatus={categoryStatus}
          onRetryCategories={onRetryCategories}
          returnFocus={installmentOpener}
          onClose={() => setInstallmentOpen(false)}
          onFinish={() => { setInstallmentOpen(false); onClose(); }}
          onSaved={onInstallmentSaved}
        />
      ) : null}
    </Modal>
  );
}

function InstallmentSheet({
  amount, categoryId, note, categories, categoryStatus, onRetryCategories, onClose, onFinish, onSaved, returnFocus,
}: {
  amount: string;
  categoryId: string | null;
  note: string;
  categories: Category[];
  categoryStatus: 'loading' | 'ready' | 'error';
  onRetryCategories?: () => void;
  onClose: () => void;
  onFinish: () => void;
  onSaved: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { styles } = useLedgerSheetTheme();
  const operation = useInstallment(onSaved);
  const [total, setTotal] = useState(amount);
  const [periods, setPeriods] = useState('3');
  const [date, setDate] = useState(localDate);
  const [category, setCategory] = useState(categoryId);
  const [remark, setRemark] = useState(note);
  const [message, setMessage] = useState('');
  const [picker, setPicker] = useState<'date' | 'category'>();
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  const dateOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const categoryOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const abandonOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const locked = !operation.ready || operation.busy || Boolean(operation.pending);
  const original = operation.pending?.body;
  const closePicker = () => setPicker(undefined);
  const dateLabel = dateTitle(original?.firstOccurredOn ?? date, '');
  const selectedCategory = original ? original.categoryId : category;
  const selectedCategoryName = categories.find(item => item.id === selectedCategory)?.name
    ?? (selectedCategory ? '已选分类' : '未分类');
  const showPicker = (value: 'date' | 'category') => {
    Keyboard.dismiss();
    setPicker(value);
  };
  const submit = () => {
    if (locked) return;
    const checked = validateInstallmentAmount(total, periods);
    if (!checked.amount || checked.periodCount === undefined) {
      setMessage(checked.error ?? '请检查分期内容');
      return;
    }
    setMessage('');
    Keyboard.dismiss();
    operation.run({ totalAmount: checked.amount, periodCount: checked.periodCount,
      firstOccurredOn: date, categoryId: category, note: remark.trim() || null }).catch(() => undefined);
  };
  return (
    <>
      <Sheet visible title={operation.result ? '分期已入账' : '分期记账'}
        onClose={operation.result ? onFinish : onClose} closable={!operation.busy} returnFocus={returnFocus}>
        {operation.result ? (
          <>
            <Panel>
              <Text style={styles.installmentTotal}>{formatYuan(operation.result.totalAmount)}</Text>
              <Text style={styles.hint}>已生成 {operation.result.periodCount} 条支出账目</Text>
            </Panel>
            {operation.result.entries.map(entry => (
              <View key={entry.id} style={styles.installmentRow}>
                <View>
                  <Text style={styles.installmentStrong}>第 {entry.installment.periodIndex} 期</Text>
                  <Text style={styles.hint}>{entry.occurredOn}</Text>
                </View>
                <Text style={styles.installmentStrong}>{formatYuan(entry.amount)}</Text>
              </View>
            ))}
            <Feedback text={operation.error} error={Boolean(operation.error)} />
            <Button title="完成" onPress={onFinish} />
          </>
        ) : (
          <>
            <View style={styles.twoCols}>
              <View style={styles.flexField}>
                <Field label="总金额（元）" value={original?.totalAmount ?? total} onChangeText={setTotal}
                  editable={!locked} keyboardType="decimal-pad" maxLength={13} placeholder="0.00" />
              </View>
              <View style={styles.flexField}>
                <Field label="期数" value={original ? String(original.periodCount) : periods} onChangeText={setPeriods}
                  editable={!locked} keyboardType="number-pad" maxLength={2} placeholder="2～36" />
              </View>
            </View>
            <Button title={`首期日期 · ${dateLabel}`} ref={dateOpener} secondary
              disabled={locked} onPress={() => showPicker('date')} />
            <Button title={`分类 · ${selectedCategoryName}`} ref={categoryOpener} secondary
              disabled={locked} onPress={() => showPicker('category')} />
            {categoryStatus === 'loading' && !original ? <Text style={styles.hint}>分类加载中…</Text> : null}
            {categoryStatus === 'error' && !original ? (
              <Button title="分类读取失败，重试" secondary disabled={locked} onPress={() => onRetryCategories?.()} />
            ) : null}
            <Field label="备注（可选）" value={original ? original.note ?? '' : remark}
              editable={!locked} onChangeText={setRemark} maxLength={200} />
            <Text style={styles.hint}>首期按所选日期记账，尾差计入首期。之后每月 1 日记一笔。生成后可逐期编辑或删除。</Text>
            {!operation.ready && !operation.error ? <Text style={styles.hint}>正在读取本机分期请求…</Text> : null}
            <Feedback text={message || operation.error} error={Boolean(message || operation.error)} />
            {original ? (
              <>
                {!operation.conflict ? <Button title="重试原操作" busy={operation.busy}
                  onPress={() => { operation.run().catch(() => undefined); }} /> : null}
                <Button title="结束确认，到账单核对" secondary disabled={operation.busy} ref={abandonOpener}
                  onPress={() => setConfirmAbandon(true)} />
              </>
            ) : !operation.ready && operation.error ? (
              <Button title="重新检查本机请求" onPress={operation.reload} />
            ) : (
              <Button title="确认生成分期" onPress={submit} disabled={!operation.ready} busy={operation.busy} />
            )}
          </>
        )}
      </Sheet>
      {original && confirmAbandon ? <ConfirmationSheet title="结束原分期确认"
        message="原分期可能已经入账。请先到账单核对，重新提交可能重复记账。"
        cancelLabel="继续保留" confirmLabel="结束并核对" returnFocus={abandonOpener}
        onCancel={() => setConfirmAbandon(false)} onConfirm={() => {
          setConfirmAbandon(false);
          operation.abandon().then(done => { if (done) onFinish(); }).catch(() => undefined);
        }} /> : null}
      {picker === 'date' ? (
        <DatePickerSheet visible title="选择首期日期" value={date} onClose={closePicker} returnFocus={dateOpener}
          onPick={value => { if (value) setDate(value); }} />
      ) : null}
      {picker === 'category' ? (
        <CategoryPickerSheet visible forEntry categories={categories} value={category} returnFocus={categoryOpener}
          onPick={value => setCategory(value ?? null)} onClose={closePicker} />
      ) : null}
    </>
  );
}

function useLedgerSheetTheme() {
  const { palette, appearance } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(palette, appearance === 'light'), [palette, appearance]);
  return { palette, appearance, styles };
}

const createStyles = (colors: SettingsPalette, light: boolean) => StyleSheet.create({
  installmentTotal: { color: colors.text, fontSize: typography.heading, fontFamily: font, fontWeight: '700' },
  installmentStrong: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
  installmentRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: spacing.sm, borderBottomWidth: 1, borderColor: colors.border },
  flex: { flex: 1 },
  recorder: { flex: 1 },
  catStatus: { gap: 6 },
  recToast: { position: 'absolute', top: 0, left: 0, right: 0, height: 350 },
  recorderContent: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md, gap: 12 },
  recorderFooter: { flexGrow: 0, maxHeight: '70%' },
  recorderFooterContent: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md, gap: 12 },
  recTypeTabs: {
    flexDirection: 'row',
    gap: 4,
    padding: 4,
    borderRadius: 12,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
  },
  recTypeTab: {
    flex: 1,
    minHeight: 40,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: colors.transparent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recTypeExpense: { backgroundColor: colors.dangerFill, borderColor: colors.danger },
  recTypeIncome: { backgroundColor: colors.successFill, borderColor: colors.successHigh },
  recTypeText: { color: colors.textSecondary, fontSize: 14.5, fontWeight: '600' },
  recTypeTextSelected: { color: colors.bubble },
  recorderAmount: { color: colors.text, fontSize: typography.big, fontWeight: '700', textAlign: 'center' },
  catGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: CAT_GAP,
    padding: spacing.sm,
  },
  catCell: {
    width: '19%',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.transparent,
  },
  catCellSelected: { borderColor: colors.primary, backgroundColor: colors.primaryTint },
  catName: { color: colors.paperInk, fontSize: typography.chip },
  catScroll: {
    backgroundColor: colors.paper,
    borderRadius: radius.lg,
  },
  iconGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  iconCell: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.transparent,
  },
  sheetText: { color: colors.text, fontSize: typography.caption, lineHeight: 21 },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  twoCols: { flexDirection: 'row', gap: spacing.sm },
  flexField: { flex: 1 },
  pad: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  padKey: { width: '32%', minHeight: 48, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  padText: { color: colors.text, fontSize: typography.heading, fontWeight: '700', fontFamily: font },
  calendarHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  calendarArrow: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  calendarArrowText: { fontSize: typography.heading, fontWeight: '700' },
  calendarTitle: { flex: 1, textAlign: 'center', fontSize: typography.body, fontWeight: '700' },
  calendarRow: { flexDirection: 'row' },
  calendarWeek: { flex: 1, textAlign: 'center', fontSize: typography.chip },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarCell: { width: '14.2857%', minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingVertical: 3 },
  calendarDay: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  calendarDayToday: { borderWidth: 1 },
  calendarDayOff: { opacity: 0.28 },
  calendarDayText: { fontSize: 13 },
  calendarDayTextSelected: { fontWeight: '700' },
  hint: { color: colors.muted, fontSize: typography.small },
  rowButtons: { flexDirection: 'row', gap: spacing.sm },
  optList: { gap: 6, marginTop: 8 },
  optAllIcon: {
    width: 32,
    height: 32,
    borderRadius: 11,
    backgroundColor: colors.surfaceHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailSub: { color: colors.muted, fontSize: typography.small, fontFamily: font },
  fieldLabel: { color: colors.textSecondary, fontSize: typography.small, fontFamily: font },
  dfield: { gap: 3, marginTop: 4 },
  amtEdit: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    minHeight: 52,
  },
  amtInput: { flex: 1, color: colors.text, fontSize: 28, fontWeight: '700', padding: 0 },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  amountSign: { color: colors.primary, fontSize: 28, fontWeight: '700', fontFamily: font },
  amountValue: { flex: 1, color: colors.text, fontSize: typography.big, fontWeight: '700', fontFamily: font },
  detailButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: spacing.sm, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  detailButtonText: { color: colors.text, fontSize: typography.caption, fontFamily: font },
  detailButtonHint: { color: colors.primary, fontSize: typography.small, fontFamily: font },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: spacing.sm, paddingVertical: 6, borderRadius: radius.round, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipSelected: { backgroundColor: colors.primary, borderColor: colors.primaryLow },
  chipText: { color: colors.textSecondary, fontSize: typography.chip, fontFamily: font },
  chipTextSelected: { color: light ? colors.surface : colors.onPrimary, fontWeight: '700', fontFamily: font },
  categoryCell: { width: '19%', alignItems: 'center', gap: 3, paddingVertical: spacing.xs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.transparent },
  categoryCellSelected: { backgroundColor: colors.surface, borderColor: colors.primary },
  categoryName: { color: colors.textSecondary, fontSize: typography.chip, fontFamily: font },
  customIcon: { width: 34, height: 34, borderRadius: 11, backgroundColor: colors.backgroundDeep, alignItems: 'center', justifyContent: 'center' },
  customPlus: { color: colors.primary, fontSize: 22, fontWeight: '700', fontFamily: font },
  ledgerTotal: { color: colors.muted, fontSize: typography.small },
  deleteAmount: { color: colors.danger, fontSize: typography.big, fontWeight: '700' },
  deleteObject: { color: colors.text, fontSize: typography.caption },
});
