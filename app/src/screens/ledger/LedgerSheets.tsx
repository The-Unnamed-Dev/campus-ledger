import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Icon } from '../../components/Icon';
import { Sheet } from '../../components/Sheet';
import { colors, font, radius, spacing, typography } from '../../theme/tokens';
import { formatYuan } from '../../budgets/budget';
import {
  SCENE_LABELS, WEEK_HEADERS, calendarCells, dateTitle, monthTitle, shiftMonth, shiftYear,
  localDate, validateAmount, sourceDetailText, type Direction, type Scene,
} from './ledgerFormat';
import type { Category } from './ledgerApi';

// 照搬 PRD Demo quest.js 的 CAT：颜色与 SVG path 一一对应。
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
  entertainment: '娱乐', housing: '其他', health: '其他', salary: '生活费',
  scholarship: '学习', gift: '其他', other: '其他',
};

function categoryArt(category?: Pick<Category, 'name' | 'icon'> | null) {
  if (category) {
    const byName = CATEGORY_ART[category.name];
    if (byName) return byName;
    const byIcon = CATEGORY_ART[ICON_TO_NAME[category.icon]];
    if (byIcon) return byIcon;
  }
  return CATEGORY_ART['其他'];
}

export function categoryColor(category?: Pick<Category, 'name' | 'icon'> | null): string {
  return categoryArt(category).color;
}

export function CategoryBadge({ category, size = 38 }: {
  category?: Pick<Category, 'name' | 'icon'> | null;
  size?: number;
}) {
  const art = categoryArt(category);
  return (
    <View
      style={[styles.badge, { width: size, height: size, backgroundColor: art.color }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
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
    </View>
  );
}

const PAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'];
const CATEGORY_ORDER = ['餐饮', '生活', '出行', '学习', '娱乐', '其他', '生活费', '兼职', '退款'];

function sortCategories(list: Category[]): Category[] {
  return [...list].sort((a, b) => {
    const ai = CATEGORY_ORDER.indexOf(a.name);
    const bi = CATEGORY_ORDER.indexOf(b.name);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
  });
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
  return (
    <View style={styles.pad}>
      {PAD_KEYS.map(key => (
        <Pressable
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
        </Pressable>
      ))}
    </View>
  );
}

export function DatePickerSheet({
  visible, title, value, min, max, allowClear = false, onPick, onClose,
}: {
  visible: boolean;
  title: string;
  value?: string;
  min?: string;
  max?: string;
  allowClear?: boolean;
  allowToday?: boolean;
  onPick: (date: string | null) => void;
  onClose: () => void;
}) {
  const [month, setMonth] = useState((value ?? localDate()).slice(0, 7));
  useEffect(() => {
    if (visible) setMonth((value ?? localDate()).slice(0, 7));
  }, [visible, value]);
  const today = localDate();
  const go = (next: string) => setMonth(
    next < MIN_MONTH ? MIN_MONTH : next > MAX_MONTH ? MAX_MONTH : next,
  );
  const disabled = (date: string) =>
    date < '2000-01-01' || date > '2099-12-31' ||
    (min !== undefined && date < min) || (max !== undefined && date > max);
  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      <View style={styles.calendarHead}>
        <Pressable accessibilityRole="button" accessibilityLabel="上一年" accessibilityHint="切换到上一年" onPress={() => go(shiftYear(month, -1))} style={styles.calendarArrow}>
          <Text style={styles.calendarArrowText}>«</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="上个月" accessibilityHint="切换到上个月" onPress={() => go(shiftMonth(month, -1))} style={styles.calendarArrow}>
          <Text style={styles.calendarArrowText}>‹</Text>
        </Pressable>
        <Text accessibilityRole="header" style={styles.calendarTitle}>{monthTitle(month)}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="下个月" accessibilityHint="切换到下个月" onPress={() => go(shiftMonth(month, 1))} style={styles.calendarArrow}>
          <Text style={styles.calendarArrowText}>›</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="下一年" accessibilityHint="切换到下一年" onPress={() => go(shiftYear(month, 1))} style={styles.calendarArrow}>
          <Text style={styles.calendarArrowText}>»</Text>
        </Pressable>
      </View>
      <View style={styles.calendarRow}>
        {WEEK_HEADERS.map(day => (
          <Text key={day} style={styles.calendarWeek}>{day}</Text>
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
              <View style={[styles.calendarDay, selected && styles.calendarDaySelected, isToday && !selected && styles.calendarDayToday, off && styles.calendarDayOff]}>
                <Text style={[styles.calendarDayText, selected && styles.calendarDayTextSelected, off && styles.calendarDayTextOff]}>
                  {Number(date.slice(8))}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      {min !== undefined ? (
        <Text style={styles.hint}>不能早于起始日期 {min}</Text>
      ) : null}
      {max !== undefined ? (
        <Text style={styles.hint}>不能晚于结束日期 {max}</Text>
      ) : null}
      <View style={styles.rowButtons}>
        {allowClear ? <Button title="清除" secondary grow onPress={() => { onPick(null); onClose(); }} /> : null}
        <Button title="取消" secondary grow onPress={onClose} />
      </View>
    </Sheet>
  );
}

export function CategoryPickerSheet({
  visible, categories, value, onPick, onClose,
}: {
  visible: boolean;
  categories: Category[];
  value: string | null | undefined;
  onPick: (id: string | null | undefined) => void;
  onClose: () => void;
}) {
  const list = Array.isArray(categories) ? categories : [];
  return (
    <Sheet visible={visible} title="选择分类" onClose={onClose}>
      <View style={styles.optList}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="全部分类"
          accessibilityHint="清除分类筛选"
          accessibilityState={{ selected: value === undefined }}
          onPress={() => { onPick(undefined); onClose(); }}
          style={[styles.opt, value === undefined && styles.optSelected]}
        >
          <View style={styles.optAllIcon}>
            <Icon name="search" size={18} color={colors.textSecondary} />
          </View>
          <Text style={styles.optLabel}>全部分类</Text>
          {value === undefined ? <Icon name="check" size={22} color={colors.primary} /> : null}
        </Pressable>
        {list.map(category => {
          const selected = value === category.id;
          return (
            <Pressable
              key={category.id}
              accessibilityRole="button"
              accessibilityLabel={category.name}
              accessibilityHint="选择该分类"
              accessibilityState={{ selected }}
              onPress={() => { onPick(category.id); onClose(); }}
              style={[styles.opt, selected && styles.optSelected]}
            >
              <CategoryBadge category={category} size={32} />
              <Text style={styles.optLabel}>{category.name}</Text>
              {selected ? <Icon name="check" size={22} color={colors.primary} /> : null}
            </Pressable>
          );
        })}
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
  visible, entry, categories, busy = false, error = '', onClose, onSave, onDelete,
}: {
  visible: boolean;
  entry: {
    id: string; direction: Direction; amount: string; occurredOn: string;
    categoryId: string | null; scene: Scene | null; merchant: string | null;
    note: string | null; version: number; source: 'manual' | 'wechat';
  };
  categories: Category[];
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSave: (payload: DetailPayload) => void;
  onDelete: () => void;
}) {
  const [amount, setAmount] = useState(entry.amount);
  const [occurredOn, setOccurredOn] = useState(entry.occurredOn);
  const [categoryId, setCategoryId] = useState(entry.categoryId);
  const [scene, setScene] = useState<Scene | null>(entry.scene);
  const [merchant, setMerchant] = useState(entry.merchant ?? '');
  const [note, setNote] = useState(entry.note ?? '');
  const [dateOpen, setDateOpen] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    setAmount(entry.amount);
    setOccurredOn(entry.occurredOn);
    setCategoryId(entry.categoryId);
    setScene(entry.scene);
    setMerchant(entry.merchant ?? '');
    setNote(entry.note ?? '');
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
        {entry.direction === 'expense' ? '支出' : '收入'} · {sourceDetailText(entry.source)}
      </Text>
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
          accessibilityLabel={`日期 ${dateTitle(occurredOn)}`}
          accessibilityHint="打开日期选择器"
          onPress={() => setDateOpen(true)}
          style={styles.detailButton}
        >
          <Text style={styles.detailButtonText}>{dateTitle(occurredOn)}</Text>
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

export function AddEntrySheet({
  visible, categories, categoryStatus = 'ready', onRetryCategories, busy = false, error = '',
  pending, onClose, onSave, onRetry, onAbandon,
}: {
  visible: boolean;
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
}) {
  const [direction, setDirection] = useState<Direction>('expense');
  const [amount, setAmount] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [merchant, setMerchant] = useState('');
  const [note, setNote] = useState('');
  const [scene, setScene] = useState<Scene | null>(null);
  const [message, setMessage] = useState('');
  const locked = Boolean(pending);
  const lockedPayload = pending?.payload;

  useEffect(() => {
    if (!visible) return;
    setDirection(lockedPayload?.direction ?? 'expense');
    setAmount(lockedPayload?.amount ?? '');
    setCategoryId(lockedPayload?.categoryId ?? null);
    setMerchant(lockedPayload?.merchant ?? '');
    setNote(lockedPayload?.note ?? '');
    setScene(lockedPayload?.scene ?? null);
    setMessage('');
  }, [visible, lockedPayload]);

  const options = sortCategories((Array.isArray(categories) ? categories : [])
    .filter(category => category.direction === direction));
  const diningId = options.find(category => category.name === '餐饮')?.id;
  const sceneVisible = direction === 'expense' && categoryId !== null && diningId === categoryId;
  const pickCategory = (id: string) => {
    if (locked) return;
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

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <LinearGradient colors={[colors.surface, colors.background, colors.backgroundDeep]} style={styles.recorder}>
        <SafeAreaView style={styles.flex} edges={['top', 'left', 'right']}>
          <ScrollView contentContainerStyle={styles.recorderContent} keyboardShouldPersistTaps="handled">
            <View style={styles.recTopTabs}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="记一笔"
                accessibilityHint="当前为记一笔"
                onPress={() => undefined}
                style={[styles.recTopTab, styles.recTopTabActive]}
              >
                <Text style={[styles.recTopTabText, styles.recTopTabTextActive]}>＋ 记一笔</Text>
              </Pressable>
              <Pressable
                disabled
                accessibilityRole="button"
                accessibilityLabel="问小禾"
                accessibilityHint="该功能尚未接入"
                accessibilityState={{ disabled: true }}
                style={styles.recTopTab}
              >
                <Text style={styles.recTopTabText}>问小禾</Text>
              </Pressable>
            </View>
            <View style={styles.recTypeTabs}>
              {(['expense', 'income'] as Direction[]).map(value => {
                const selected = direction === value;
                return (
                  <Pressable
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
                  </Pressable>
                );
              })}
            </View>
            <View>
              <LinearGradient colors={[colors.surfaceHigh, colors.surface]} style={styles.wallet}>
                <Text style={styles.walletLabel}>本月账本</Text>
                <Text style={styles.walletAmount}>{formatYuan(amount || '0.00')}</Text>
              </LinearGradient>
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
              <View style={styles.catGrid}>
                {options.map(category => {
                  const selected = categoryId === category.id;
                  return (
                    <Pressable
                      key={category.id}
                      accessibilityRole="button"
                      accessibilityLabel={category.name}
                      accessibilityHint={selected ? '再点一次取消选择' : '选择该分类'}
                      accessibilityState={{ selected, disabled: locked }}
                      onPress={() => pickCategory(category.id)}
                      style={[styles.catCell, selected && styles.catCellSelected]}
                    >
                      <CategoryBadge category={category} size={34} />
                      <Text style={styles.catName} numberOfLines={1}>{category.name}</Text>
                    </Pressable>
                  );
                })}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="自定义"
                  accessibilityHint="自定义分类尚未接入"
                  onPress={() => { if (!locked) setMessage('自定义分类暂未接入'); }}
                  style={styles.catCell}
                >
                  <View style={styles.customIcon}><Text style={styles.customPlus}>＋</Text></View>
                  <Text style={styles.catName}>自定义</Text>
                </Pressable>
              </View>
            </View>
            {sceneVisible ? (
              <View style={styles.tagRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="无场景"
                  accessibilityHint="清除餐饮场景"
                  accessibilityState={{ selected: scene === null, disabled: locked }}
                  onPress={() => { if (!locked) setScene(null); }}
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
                      accessibilityState={{ selected, disabled: locked }}
                      onPress={() => { if (!locked) setScene(key); }}
                      style={[styles.chip, selected && styles.chipSelected]}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{SCENE_LABELS[key]}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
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
      </LinearGradient>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  recorder: { flex: 1 },
  catStatus: { gap: 6 },
  recorderContent: { paddingHorizontal: 16, paddingBottom: 32, gap: 12 },
  recTopTabs: { flexDirection: 'row', gap: spacing.sm, justifyContent: 'center', marginTop: spacing.sm },
  recTopTab: {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: colors.borderHigh,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recTopTabActive: { borderColor: colors.primary },
  recTopTabText: { color: colors.textSecondary, fontSize: 15, fontWeight: '600' },
  recTopTabTextActive: { color: colors.text },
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
  wallet: {
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  walletLabel: { color: colors.textSecondary, fontSize: typography.caption, fontWeight: '600' },
  walletAmount: { color: colors.text, fontSize: typography.big, fontWeight: '700' },
  catGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    padding: spacing.sm,
    backgroundColor: colors.paper,
    borderBottomLeftRadius: 14,
    borderBottomRightRadius: 14,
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
  catCellSelected: { borderColor: colors.primary, backgroundColor: 'rgba(245,195,78,0.16)' },
  catName: { color: colors.paperInk, fontSize: typography.chip },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  twoCols: { flexDirection: 'row', gap: spacing.sm },
  flexField: { flex: 1 },
  badge: { alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  pad: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  padKey: { width: '32%', minHeight: 48, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  padText: { color: colors.text, fontSize: typography.heading, fontWeight: '700', fontFamily: font },
  calendarHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  calendarArrow: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm, backgroundColor: colors.surface },
  calendarArrowText: { color: colors.primary, fontSize: typography.heading, fontWeight: '700' },
  calendarTitle: { flex: 1, textAlign: 'center', color: colors.text, fontSize: typography.body, fontWeight: '700' },
  calendarRow: { flexDirection: 'row' },
  calendarWeek: { flex: 1, textAlign: 'center', color: colors.muted, fontSize: typography.chip },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarCell: { width: '14.2857%', minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingVertical: 3 },
  calendarDay: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  calendarDaySelected: { backgroundColor: colors.primary },
  calendarDayToday: { borderWidth: 1, borderColor: colors.primary },
  calendarDayOff: { opacity: 0.28 },
  calendarDayText: { color: colors.text, fontSize: 13 },
  calendarDayTextSelected: { color: colors.onPrimary, fontWeight: '700' },
  calendarDayTextOff: { color: colors.muted },
  hint: { color: colors.muted, fontSize: typography.small },
  rowButtons: { flexDirection: 'row', gap: spacing.sm },
  optList: { gap: 6, marginTop: 8 },
  opt: {
    minHeight: 52,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.backgroundDeep,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optSelected: { borderColor: colors.primary, backgroundColor: 'rgba(245,195,78,0.1)' },
  optAllIcon: {
    width: 32,
    height: 32,
    borderRadius: 11,
    backgroundColor: colors.surfaceHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optLabel: { flex: 1, color: colors.text, fontSize: 15, fontFamily: font },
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
  chipTextSelected: { color: colors.onPrimary, fontWeight: '700', fontFamily: font },
  categoryCell: { width: '19%', alignItems: 'center', gap: 3, paddingVertical: spacing.xs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.transparent },
  categoryCellSelected: { backgroundColor: colors.surface, borderColor: colors.primary },
  categoryName: { color: colors.textSecondary, fontSize: typography.chip, fontFamily: font },
  customIcon: { width: 34, height: 34, borderRadius: 11, backgroundColor: colors.backgroundDeep, alignItems: 'center', justifyContent: 'center' },
  customPlus: { color: colors.primary, fontSize: 22, fontWeight: '700', fontFamily: font },
  ledgerTotal: { color: colors.muted, fontSize: typography.small },
  deleteAmount: { color: colors.danger, fontSize: typography.big, fontWeight: '700' },
  deleteObject: { color: colors.text, fontSize: typography.caption },
});
