import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Animated, Easing, PixelRatio, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { CommonActions, StackActions, useFocusEffect, useIsFocused } from '@react-navigation/native';
import Svg, {
  Circle, Defs, G, Line, LinearGradient as SvgGradient, Path, Rect, Stop,
  Text as SvgText,
} from 'react-native-svg';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useMotionReduced } from '../../motion/MotionProvider';
import { TrendLine } from '../../motion/TrendLine';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
import { dailyBudgetCents, formatYuan } from '../../budgets/budget';
import { useBudget } from '../../budgets/useBudget';
import { Button, Feedback, Page, Panel, ui } from '../../components/AccountUI';
import { CheckboxMark } from '../../components/CheckboxMark';
import { Segmented, TabBar, Toast, XiaoheLoading } from '../../components/HomeParts';
import { TabPageContent, useTabPageLoading } from '../../components/TabPageContent';
import type { MainTabScreenProps, RootStackParamList } from '../../navigation/RootNavigator';
import { afterTabPaint } from '../../navigation/afterTabPaint';
import { useMainTabReady, type MainTabParamList } from '../../navigation/MainTabs';
import { useSettingsAppearance, type SettingsPalette } from '../../theme/settingsAppearance';
import { colors as themeColors, font, radius, spacing, typography } from '../../theme/tokens';
import {
  LEDGER_RANGE_OPTIONS, SCENE_LABELS, compactYuan, dateTitle, dayTotals, groupByDate, localDate, monthStart,
  monthTitle, rangeOf, shiftMonth, shortDateTitle, signedAmount,
  type Direction,
} from './ledgerFormat';
import {
  axisTicks, chartMetrics, cumulativeCents, dailyCents, dayLabelIndices, isEmptyPeriod,
  labelMode, lastDayIndex, lastMonthIndex, niceTicks, paceDiffCents, parseBalanceCents, parseCents,
  topLabelIndices,
} from './trendSeries';
import {
  deleteEntry, getCalendar, getFilteredCategoryShare, getEntry, getOverview,
  listCategories, updateEntry,
  type CalendarResult, type Category, type FilteredCategoryShare, type LedgerEntry, type Overview,
} from './ledgerApi';
import {
  CategoryBadge,
  DeleteConfirmSheet, EntryDetailSheet, categoryColor,
  type DetailPayload,
} from './LedgerSheets';
import { AddEntryModal } from './AddEntryModal';
import { LedgerFilterSheet } from './LedgerFilterSheet';
import { DEFAULT_LEDGER_FILTERS, useLedgerFilters, type LedgerFilters } from './useLedgerFilters';
import { useAddEntry } from './useAddEntry';
import { categoryEvents } from './customCategory';
import { dailyBounds } from './dailyLedger';
import { useLedgerPage } from './useLedgerPage';
import { ledgerRefreshAfterMs, notifyLedgerChanged, useLedgerChanges } from './ledgerChanges';
import { ReportExport } from './ReportExport';
import { AutoClassificationSheet } from './AutoClassificationSheet';
import { FilterShortcut } from './FilterShortcut';
import { useClassification } from './useClassification';

type Props = MainTabScreenProps<'Ledger'> | NativeStackScreenProps<RootStackParamList, 'LedgerContext' | 'DailyLedger'>;
type Tab = 'detail' | 'category' | 'trend';
type ShareState = { userId: string; key: string } & (
  { status: 'ready'; data: FilteredCategoryShare } |
  { status: 'error'; message: string } |
  { status: 'unavailable' }
);
type CategoriesResult = { userId: string; items: Category[]; status: 'ready' | 'error' };
type TrendResult = {
  key: string;
  overview: Overview | null;
  calendar: CalendarResult | null;
  trendError: string;
  calendarError: string;
};
const noCategories: Category[] = [];

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'INVALID_AMOUNT': return '金额格式或范围无效';
      case 'INVALID_SCENE': return '收入账目不支持餐饮场景';
      case 'INVALID_BUSINESS_DATE': return '日期无效';
      case 'NOT_FOUND': return '账目不存在或已删除';
      case 'LEDGER_VERSION_CONFLICT': return '账目已更新，请重新打开后再保存';
      case 'IDEMPOTENCY_CONFLICT': return '原操作与当前内容不一致，请重新提交';
      case 'REQUEST_IN_PROGRESS': return '原操作仍在处理中，请稍后重试';
      case 'IDEMPOTENCY_RESULT_UNAVAILABLE': return '原操作结果无法确认，请到账单核对';
      case 'SERVICE_UNAVAILABLE':
      case 'NETWORK_ERROR':
      case 'TIMEOUT': return '服务暂时不可用，请稍后重试';
      default: return '操作失败，请稍后重试';
    }
  }
  return '操作失败，请稍后重试';
}

// PRD .cbar：柱条按分类着色，740ms cubic-bezier(.2,.8,.2,1) 从 0 生长。
function ShareRow({ item, category, direction, onPress, styles }: {
  styles: ReturnType<typeof createStyles>;
  item: FilteredCategoryShare['categories'][number];
  category?: Category;
  direction?: Direction;
  onPress: () => void;
}) {
  const percent = Math.round(item.shareBps / 100);
  const reduced = useMotionReduced();
  const progress = useRef(new Animated.Value(reduced ? percent : 0)).current;
  useEffect(() => {
    // 系统“移除动画”开启时直接显示最终长度（JS 驱动的动画不受系统动画缩放影响）。
    if (reduced) {
      progress.setValue(percent);
      return;
    }
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: percent,
      duration: 700,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [percent, progress, reduced]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.name ?? '未分类'} ${formatYuan(item.amount)}，占比 ${percent}%`}
      accessibilityHint="在明细中查看该分类"
      onPress={onPress}
      style={styles.shareRow}
    >
      <CategoryBadge category={category} fallbackDirection={direction} />
      <View style={styles.entryMain}>
        <View style={styles.shareHead}>
          <Text style={[styles.entryTitle, styles.shareText]}>{item.name ?? '未分类'}</Text>
          <Text style={[styles.entryTags, styles.shareText]}>{formatYuan(item.amount)} · {percent}%</Text>
        </View>
        <View style={styles.shareTrack}>
          <Animated.View
            style={[styles.shareFill, {
              backgroundColor: categoryColor(category),
              width: progress.interpolate({ inputRange: [0, 100], outputRange: ['0%', '100%'] }),
            }]}
          />
        </View>
      </View>
    </Pressable>
  );
}

const EntryRow = memo(function LedgerEntryRow({ item, category, last, onPress, selectable, selected, styles }: {
  styles: ReturnType<typeof createStyles>;
  item: LedgerEntry;
  category?: Category;
  last: boolean;
  onPress: (item: LedgerEntry) => void;
  selectable?: boolean;
  selected?: boolean;
}) {
  const categoryName = category?.name ?? '未分类';
  const title = item.merchant?.trim() || categoryName;
  const classification = [categoryName === title ? null : categoryName, item.scene && SCENE_LABELS[item.scene]]
    .filter(Boolean).join(' · ');
  const period = item.installment ? `第 ${item.installment.periodIndex}/${item.installment.periodCount} 期` : null;
  const note = item.note?.trim();
  const remark = note === title ? null : note;
  const amountLabel = `${item.direction === 'expense' ? '支出' : '收入'} ${formatYuan(item.amount)}`;
  return (
    <Pressable
      accessibilityRole={selectable ? 'checkbox' : 'button'}
      accessibilityState={selectable ? { checked: selected === true } : undefined}
      accessibilityLabel={[title, amountLabel, classification, period, remark].filter(Boolean).join('，')}
      accessibilityHint={selectable ? '选择或取消选择此账目，用于批量删除' : '打开账目详情'}
      onPress={() => onPress(item)}
      style={[styles.rec, !last && styles.recDivider]}
    >
      {selectable ? (
        <CheckboxMark checked={selected === true} />
      ) : <CategoryBadge category={category} fallbackDirection={item.direction} size={38} />}
      <View style={styles.recMain}>
        <Text style={styles.recTitle} numberOfLines={1}>{title}</Text>
        {classification || period || remark ? (
          <View style={styles.recSub}>
            {classification ? <Text style={styles.recSubText}>{classification}</Text> : null}
            {period ? <Text style={styles.recSubText}>{period}</Text> : null}
            {remark ? <Text style={styles.recSubText}>{remark}</Text> : null}
          </View>
        ) : null}
      </View>
      <Text style={[styles.recAmount, item.direction === 'income' && styles.incomeText]}>
        {signedAmount(item.direction, item.amount)}
      </Text>
    </Pressable>
  );
});

export function LedgerScreen({ navigation, route }: Props) {
  const focused = useIsFocused();
  const { manager, state } = useSession();
  const { signal, revision } = useLedgerChanges();
  const { appearance, palette: colors } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { width, fontScale } = useWindowDimensions();
  const stackActions = width / fontScale < 285;
  const chartHighlight = appearance === 'light' ? colors.primary : colors.primaryHigh;
  const isDaily = route.name === 'DailyLedger';
  const isMainTab = route.name === 'Ledger';
  const selectedDate = route.params && 'date' in route.params ? route.params.date : '';
  const aiBasis = route.params && 'aiBasis' in route.params ? route.params.aiBasis : undefined;
  const importedRange = route.params && 'importedRange' in route.params ? route.params.importedRange : undefined;
  const [tab, setTab] = useState<Tab>('detail');
  const contextualRange = importedRange ?? (aiBasis ? { from: aiBasis.startOn, to: aiBasis.endOn } : undefined);
  const { filters, ready: filtersReady, setFilters, saveFilters, clearCategory } =
    useLedgerFilters(manager.baseUrl, state.userId, !isDaily && !aiBasis, contextualRange, signal);
  const { range, custom, direction, categoryId } = filters;
  const [filterOpen, setFilterOpen] = useState(false);
  const filterTrigger = useRef<ComponentRef<typeof Pressable>>(null);
  const [categoryResult, setCategoryResult] = useState<CategoriesResult>();
  const currentCategories = categoryResult?.userId === state.userId ? categoryResult : undefined;
  const categories = currentCategories?.items ?? noCategories;
  const invalidCategory = categoryId != null && currentCategories?.status === 'ready' &&
    !categories.some(category => category.id === categoryId) ? categoryId : undefined;
  const bounds = isDaily ? dailyBounds(selectedDate) : undefined;
  const window = rangeOf(range, custom);
  const from = window.from;
  const to = window.toExclusive;
  const queryDirection = direction === 'all' ? undefined : direction;
  const [drilldownCategoryId, setDrilldownCategoryId] = useState<string | null>();
  const categoryDrilldown = drilldownCategoryId !== undefined;
  const detailCategoryId = categoryDrilldown ? drilldownCategoryId : categoryId;
  const { items, nextCursor, totalCount, totals, loading, moreLoading, error, load, reload, status: listStatus } = useLedgerPage({
    ...(isDaily ? bounds ?? { from: '' } : { from, to }),
    direction: queryDirection, categoryId: detailCategoryId, limit: 20,
  }, filtersReady && (!isDaily || bounds !== undefined), isMainTab, revision);
  const [selected, setSelected] = useState<LedgerEntry | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [askBulkDelete, setAskBulkDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [toast, setToast] = useState('');
  const [shareState, setShareState] = useState<ShareState | null>(null);
  const shareKey = JSON.stringify([state.userId, from, to, direction, categoryId === undefined ? 'all' : categoryId]);
  const currentShare = filtersReady && shareState?.key === shareKey ? shareState : null;
  const share = currentShare?.status === 'ready' ? currentShare.data : null;
  const shareUnavailable = shareState?.userId === state.userId && shareState?.status === 'unavailable';
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollOffset = useRef(0);
  const categoryOffset = useRef(0);
  const restoreCategoryOffset = useRef(false);
  const [trendResult, setTrendResult] = useState<TrendResult | null>(null);
  const [calendarMonth, setCalendarMonth] = useState(monthStart().slice(0, 7));
  const [trendPeriod, setTrendPeriod] = useState<'month' | 'year'>('month');
  const trendKey = JSON.stringify([state.userId, calendarMonth, trendPeriod]);
  const currentTrend = trendResult?.key === trendKey ? trendResult : null;
  const overview = currentTrend?.overview ?? null;
  const calendar = currentTrend?.calendar ?? null;
  const trendError = currentTrend?.trendError ?? '';
  const calendarError = currentTrend?.calendarError ?? '';
  const [trendDirection, setTrendDirection] = useState<Direction>('expense');
  const [trendView, setTrendView] = useState<'daily' | 'cumulative'>('daily');
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const detailSeq = useRef(0);
  const categorySeq = useRef(0);
  const shareRequest = useRef<AbortController | null>(null);
  const shareRead = useRef<{ key: string; revision: number; at: number } | undefined>(undefined);
  const trendSeq = useRef(0);
  const trendRead = useRef<{ key: string; revision: number; at: number } | undefined>(undefined);
  const detailForm = useRef(new FormOperation());
  const deleteForm = useRef(new FormOperation());
  const monthBudget = useBudget('month', `${calendarMonth}-01`, tab === 'trend' && trendPeriod === 'month');
  const { reload: reloadMonthBudget } = monthBudget;
  const trendBudgetRevision = useRef(revision);
  const showMainTab = (screen: keyof MainTabParamList) => {
    navigation.dispatch(isMainTab ? CommonActions.navigate(screen) : StackActions.popTo('Main', { screen }));
  };

  const showToast = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => setToast(''), 3000);
  }, []);

  const loadCategories = useCallback(async () => {
    const userId = state.userId;
    if (!userId) return;
    const sequence = ++categorySeq.current;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    try {
      const next = await listCategories(scope.client, scope.signal);
      if (!Array.isArray(next)) throw new Error('分类响应格式错误');
      if (sequence === categorySeq.current && scope.current()) {
        setCategoryResult({ userId, items: next, status: 'ready' });
      }
    } catch {
      if (sequence === categorySeq.current && scope.current()) {
        setCategoryResult(current => ({
          userId, items: current?.userId === userId ? current.items : noCategories, status: 'error',
        }));
      }
    }
  }, [manager, state.userId]);

  const rememberCategory = (category: Category) => {
    if (!currentCategories) return;
    categorySeq.current += 1;
    setCategoryResult(current => current && current.userId === state.userId &&
      !current.items.some(item => item.id === category.id)
      ? { ...current, items: [...current.items, category] }
      : current);
  };

  const loadShare = useCallback(async () => {
    if (!state.userId || !filtersReady) return;
    const userId = state.userId;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    shareRequest.current?.abort();
    const controller = new AbortController();
    shareRequest.current = controller;
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    if (scope.signal.aborted) controller.abort();
    const accept = () => !controller.signal.aborted && scope.current();
    try {
      const next = await getFilteredCategoryShare(
        scope.client, { from, to, direction: queryDirection, categoryId }, controller.signal,
      );
      if (accept()) {
        shareRead.current = { key: shareKey, revision, at: Date.now() };
        setShareState({ userId, key: shareKey, status: 'ready', data: next });
      }
    } catch (caught) {
      if (!accept()) return;
      shareRead.current = undefined;
      if (caught instanceof ApiError && caught.status === 404) {
        restoreCategoryOffset.current = false;
        setDrilldownCategoryId(undefined);
        setShareState({ userId, key: shareKey, status: 'unavailable' });
        setTab(previous => previous === 'category' ? 'detail' : previous);
        return;
      }
      setShareState({ userId, key: shareKey, status: 'error', message: errorText(caught) });
    } finally {
      scope.signal.removeEventListener('abort', abort);
      if (shareRequest.current === controller) shareRequest.current = null;
    }
  }, [manager, state.userId, filtersReady, shareKey, from, to, queryDirection, categoryId, revision]);

  const loadTrend = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const id = ++trendSeq.current;
    const start = trendPeriod === 'month'
      ? `${calendarMonth}-01` : `${calendarMonth.slice(0, 4)}-01-01`;
    const [overviewResult, calendarResult] = await Promise.allSettled([
      getOverview(scope.client, { period: trendPeriod, start }, scope.signal),
      trendPeriod === 'month'
        ? getCalendar(scope.client, { month: calendarMonth }, scope.signal)
        : Promise.resolve(null),
    ]);
    if (id !== trendSeq.current || !scope.current()) return;
    trendRead.current = overviewResult.status === 'fulfilled' && calendarResult.status === 'fulfilled'
      ? { key: trendKey, revision, at: Date.now() }
      : undefined;
    setTrendResult({
      key: trendKey,
      overview: overviewResult.status === 'fulfilled' ? overviewResult.value : null,
      calendar: calendarResult.status === 'fulfilled' ? calendarResult.value : null,
      trendError: overviewResult.status === 'rejected' ? errorText(overviewResult.reason) : '',
      calendarError: calendarResult.status === 'rejected' ? errorText(calendarResult.reason) : '',
    });
  }, [manager, calendarMonth, trendPeriod, trendKey, revision]);

  const [classificationOpen, setClassificationOpen] = useState(false);
  const classificationTrigger = useRef<ComponentRef<typeof Pressable>>(null);
  const classification = useClassification(classificationOpen, () => {
    if (signal) notifyLedgerChanged(signal);
  });
  useEffect(() => { setClassificationOpen(false); }, [state.userId]);

  useEffect(() => {
    setFilterOpen(false);
    setSelected(null);
    setDetailOpen(false);
    setCategoryResult(undefined);
    setShareState(null);
    shareRead.current = undefined;
    setDrilldownCategoryId(undefined);
    categoryOffset.current = 0;
    restoreCategoryOffset.current = false;
    // 换号后旧会话的趋势与日历一律丢弃；递增序号让在途请求的收尾不再改动新会话状态。
    trendSeq.current += 1;
    trendRead.current = undefined;
    setTrendResult(null);
    if (state.userId) loadCategories().catch(() => undefined);
  }, [state.userId, loadCategories]);

  useFocusEffect(useCallback(() => () => { ++detailSeq.current; }, []));

  // 记一笔中新建/删除了分类（首页或本页）：刷新筛选与详情使用的分类列表；
  // 筛选正使用被删分类时重置为全部分类（PRD §10）。
  useEffect(() => categoryEvents.subscribe(change => {
    if (change.userId !== state.userId) return;
    loadCategories().catch(() => undefined);
    if (change.deletedId !== undefined) {
      clearCategory(change.deletedId);
      setDrilldownCategoryId(current => current === change.deletedId ? undefined : current);
    }
  }), [state.userId, loadCategories, clearCategory]);

  useEffect(() => {
    if (invalidCategory !== undefined) clearCategory(invalidCategory);
  }, [invalidCategory, clearCategory]);

  useFocusEffect(useCallback(() => {
    if (tab !== 'category') return;
    const previous = shareRead.current;
    const current = isMainTab && previous?.key === shareKey;
    if (current && previous.revision === revision && Date.now() - previous.at < ledgerRefreshAfterMs) return;
    const run = () => { loadShare().catch(() => undefined); };
    const cancel = current ? afterTabPaint(run) : undefined;
    if (!cancel) run();
    return () => {
      cancel?.();
      shareRequest.current?.abort();
    };
  }, [isMainTab, tab, loadShare, revision, shareKey]));

  const changeTab = (next: Tab) => {
    if (next === tab) return;
    restoreCategoryOffset.current = next === 'category' && categoryDrilldown;
    if (next === 'category') {
      shareRead.current = undefined;
      setShareState(null);
    }
    if (next === 'trend') {
      trendSeq.current += 1;
      trendRead.current = undefined;
      setTrendResult(null);
    }
    if (next !== 'detail') setDrilldownCategoryId(undefined);
    // 切换视图后列表内容会变，保留跨视图的勾选容易误删，直接退出多选。
    setSelectMode(false);
    setPicked(new Set<string>());
    setAskBulkDelete(false);
    setTab(next);
  };

  const restoreCategoryScroll = () => {
    if (!restoreCategoryOffset.current) return;
    requestAnimationFrame(() => {
      if (!restoreCategoryOffset.current) return;
      restoreCategoryOffset.current = false;
      scroll.current?.scrollTo({ y: categoryOffset.current, animated: false });
    });
  };

  const openCategoryDetail = (id: string | null) => {
    categoryOffset.current = scrollOffset.current;
    scroll.current?.scrollTo({ y: 0, animated: false });
    setDrilldownCategoryId(id);
    setTab('detail');
  };

  useFocusEffect(useCallback(() => {
    if (tab !== 'trend' || !state.userId) return;
    const previous = trendRead.current;
    const current = isMainTab && previous?.key === trendKey;
    const run = () => {
      if (!current || previous.revision !== revision || Date.now() - previous.at >= ledgerRefreshAfterMs) {
        loadTrend().catch(() => undefined);
      }
      if (trendPeriod === 'month' && trendBudgetRevision.current !== revision) {
        trendBudgetRevision.current = revision;
        reloadMonthBudget();
      }
    };
    if (current) return afterTabPaint(run);
    run();
  }, [isMainTab, tab, state.userId, loadTrend, revision, trendKey, trendPeriod, reloadMonthBudget]));

  const resetFilters = () => {
    setDrilldownCategoryId(undefined);
    saveFilters(DEFAULT_LEDGER_FILTERS);
    exitSelect();
  };

  const hasFilters = range !== DEFAULT_LEDGER_FILTERS.range ||
    direction !== DEFAULT_LEDGER_FILTERS.direction || detailCategoryId !== undefined;
  const emptyLedger = (
    <View style={styles.empty}>
      <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={styles.emptyTitle}>
        {isDaily ? '当天暂无符合条件的账单' : hasFilters ? '没有符合筛选条件的账单' : '本月还没有记账'}
      </Text>
      {isDaily || hasFilters ? (
        <Button title={isDaily ? '恢复当天全部收支' : '清除筛选'} secondary onPress={resetFilters} />
      ) : null}
    </View>
  );

  const applyFilters = (next: LedgerFilters) => {
    setDrilldownCategoryId(undefined);
    saveFilters(next);
    exitSelect();
    setFilterOpen(false);
  };

  const openDetail = useCallback(async (item: LedgerEntry) => {
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const id = ++detailSeq.current;
    setDetailError('');
    try {
      const entry = await getEntry(scope.client, item.id, scope.signal);
      if (id !== detailSeq.current || !scope.current()) return;
      setSelected(entry);
      setDetailOpen(true);
    } catch (caught) {
      if (id !== detailSeq.current || !scope.current()) return;
      showToast(errorText(caught));
      if (caught instanceof ApiError && caught.status === 404) { await reload(); }
    }
  }, [manager, reload, showToast]);

  const saveDetail = async (payload: DetailPayload) => {
    if (!selected) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    setBusy(true);
    setDetailError('');
    const key = detailForm.current.for(payload);
    try {
      const updated = await updateEntry(scope.client, selected.id, payload, key, scope.signal);
      if (!scope.current()) return;
      detailForm.current.clear();
      setSelected(updated);
      setDetailOpen(false);
      showToast('账目已更新，收支、预算和统计已同步');
      notifyLedgerChanged(scope.signal);
    } catch (caught) {
      if (scope.current()) setDetailError(errorText(caught));
    } finally {
      if (scope.current()) setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!selected) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    setBusy(true);
    setDeleteError('');
    const key = deleteForm.current.for({ id: selected.id, version: selected.version });
    try {
      await deleteEntry(scope.client, selected.id, selected.version, key, scope.signal);
      if (!scope.current()) return;
      deleteForm.current.clear();
      setDeleteOpen(false);
      setDetailOpen(false);
      setSelected(null);
      showToast('账目已删除');
      notifyLedgerChanged(scope.signal);
    } catch (caught) {
      if (scope.current()) setDeleteError(errorText(caught));
    } finally {
      if (scope.current()) setBusy(false);
    }
  };

  const enterSelect = () => {
    setSelectMode(true);
    setPicked(new Set<string>());
    setAskBulkDelete(false);
  };

  const exitSelect = () => {
    setSelectMode(false);
    setPicked(new Set<string>());
    setAskBulkDelete(false);
  };

  const togglePick = useCallback((item: LedgerEntry) => {
    setPicked(previous => {
      const next = new Set(previous);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  }, []);

  const pickAll = () => {
    setPicked(new Set(items.map(item => item.id)));
  };

  // 服务端只有单条删除接口，这里按选中项逐条删除：每条用自己的 id+version 换幂等键，
  // 中途失败不影响已删除的账目，最后如实报告成功与失败条数。
  const removePicked = async () => {
    const targets = items.filter(item => picked.has(item.id));
    if (!targets.length || busy) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    setBusy(true);
    let removed = 0;
    let failed = 0;
    try {
      for (const entry of targets) {
        if (!scope.current()) return;
        const key = deleteForm.current.for({ id: entry.id, version: entry.version });
        try {
          await deleteEntry(scope.client, entry.id, entry.version, key, scope.signal);
          deleteForm.current.clear();
          removed += 1;
        } catch {
          failed += 1;
        }
      }
    } finally {
      if (scope.current()) setBusy(false);
    }
    if (!scope.current()) return;
    setAskBulkDelete(false);
    setSelectMode(false);
    setPicked(new Set<string>());
    showToast(failed ? `已删除 ${removed} 条，${failed} 条失败` : `已删除 ${removed} 条`);
    notifyLedgerChanged(scope.signal);
  };

  const recorder = useAddEntry(() => {
    loadCategories().catch(() => undefined);
  });

  const categoryOf = (id: string | null) => id === null ? undefined
    : categories.find(category => category.id === id);
  const today = localDate();
  const currentMonth = today.slice(0, 7);
  const isYear = trendPeriod === 'year';
  const calendarYear = calendarMonth.slice(0, 4);
  const isCurrentMonth = calendarMonth === currentMonth;
  const isCurrentYear = calendarYear === today.slice(0, 4);
  const canGoNext = isYear ? !isCurrentYear : calendarMonth < currentMonth;
  // 月视图节点是天，年视图节点是月。
  const dayCount = overview?.trend.length ?? (isYear ? 12 : 30);
  // 当月画到今天、历史月画到月末；当年画到当前月、历史年画到 12 月。
  const lastIndex = overview
    ? (isYear
      ? lastMonthIndex(calendarYear, dayCount, today)
      : lastDayIndex(calendarMonth, dayCount, today))
    : -1;
  const cumulative = overview
    ? cumulativeCents(overview.trend, trendDirection, lastIndex)
    : [];
  const daily = overview ? dailyCents(overview.trend, trendDirection, lastIndex) : [];
  // 节点金额不合契约时整组数据标记为不可用，不画成零支出。
  const seriesBroken = cumulative === null || daily === null;
  const series = cumulative ?? [];
  const days = daily ?? [];
  const runCents = series.length ? series[series.length - 1] : 0;
  const throughIndex = Math.max(0, series.length - 1);
  const elapsedDays = series.length;
  // 年视图没有「年预算」口径，不参与节奏比较。
  const monthAmount = !isYear && monthBudget.state.status === 'ready'
    ? monthBudget.state.view.budget?.amount : undefined;
  const budgetCents = monthAmount === undefined ? null : parseCents(monthAmount);
  const pacing = !isYear && trendDirection === 'expense' && budgetCents !== null && budgetCents > 0;
  const dailyAverageCents = pacing ? dailyBudgetCents(budgetCents, dayCount) : null;

  // 两张图各自定标：每日按「单日最大值 vs 日均预算」，累计按实际累计值。
  // 累计图若与月预算同轴，量级差会把曲线压成一条直线。
  const maxDailyCents = days.reduce<number>((max, value) => Math.max(max, value ?? 0), 0);
  const dailyTopYuan = Math.max(maxDailyCents / 100, (dailyAverageCents ?? 0) / 100, 1) * 1.2;
  const cumulativeTopYuan = Math.max(runCents / 100, 1) * 1.2;
  const yTicks = niceTicks(trendView === 'daily' ? dailyTopYuan : cumulativeTopYuan);
  const yTopCents = (yTicks[yTicks.length - 1] ?? 1) * 100;

  // 系统字号放大时同步放大 SVG 文字，并按比例留出左边距与底部边距，
  // 否则轴标签会压到图形上。
  const metrics = chartMetrics(PixelRatio.getFontScale());
  const labelSize = metrics.labelSize;
  const W = metrics.width;
  const H = metrics.height;
  const L = metrics.left;
  const R = 8;
  const T = 10;
  const B = metrics.bottom;
  const plotW = W - L - R;
  const plotH = H - T - B;
  const chartX = (index: number) => L + (index * plotW) / Math.max(1, dayCount - 1);
  const chartY = (cents: number) => T + (1 - cents / Math.max(1, yTopCents)) * plotH;
  // 每根柱子一个不小于 18 宽的触摸/焦点热区，方便点选与读屏逐节点浏览。
  const slotWidth = plotW / Math.max(1, dayCount);
  const hitWidth = Math.max(slotWidth, 18);
  const xTicks = axisTicks(dayCount);
  const nonZeroBars = days.filter(value => (value ?? 0) > 0).length;
  const barLabels = labelMode(nonZeroBars, plotW) === 'all'
    ? days.map((value, index) => ((value ?? 0) > 0 ? index : -1)).filter(index => index >= 0)
    : topLabelIndices(days, 3);
  // 柱子稀疏时逐根标日期；与横轴刻度同日的交给柱子，避免重复。
  const barDayLabels = labelMode(nonZeroBars, plotW) === 'all'
    ? dayLabelIndices(barLabels, dayCount, plotW, 18 * metrics.scale) : [];
  const barDays = barDayLabels.map(index => index + 1);
  const axisDays = xTicks.filter(day => !barDays.includes(day));
  const barWidth = Math.max(3, Math.min(7, plotW / Math.max(1, dayCount) - 1.6));
  const cumPts = series
    .map((value, index) => `${chartX(index).toFixed(1)},${chartY(value).toFixed(1)}`)
    .join(' ');
  const cumArea = series.length
    ? [
      `M${chartX(0).toFixed(1)},${(H - B).toFixed(1)}`,
      ...series.map((value, index) => `L${chartX(index).toFixed(1)},${chartY(value).toFixed(1)}`),
      `L${chartX(series.length - 1).toFixed(1)},${(H - B).toFixed(1)}`,
      'Z',
    ].join(' ')
    : '';

  const paceDiff = pacing && series.length
    ? paceDiffCents(runCents, budgetCents, elapsedDays, dayCount) : null;
  const emptyPeriod = overview !== null && !seriesBroken && isEmptyPeriod(overview.totals);
  // 顶部三栏与趋势图取同一次响应，避免收入、支出、结余各自成数。
  const totalsIncome = overview ? parseCents(overview.totals.income) : null;
  const totalsExpense = overview ? parseCents(overview.totals.expense) : null;
  const totalsBalance = overview ? parseBalanceCents(overview.totals.balance) : null;
  const spentCents = trendDirection === 'expense' ? totalsExpense : totalsIncome;
  const usagePercent = budgetCents !== null && budgetCents > 0 && spentCents !== null
    ? (spentCents / budgetCents) * 100 : null;
  const budgetPrefix = isCurrentMonth
    ? '本月预算' : `${Number(calendarMonth.slice(5, 7))} 月预算`;
  const directionName = trendDirection === 'expense' ? '支出' : '收入';
  const nodeUnit = isYear ? '月' : '日';
  // 当月累计只画到今天、当年累计只画到当前月，图例里点名截止节点。
  const cumLegend = `● 累计${directionName}`
    + (lastIndex >= 0 && lastIndex < dayCount - 1 ? ` · 截至 ${lastIndex + 1} ${nodeUnit}` : '');
  const budgetLine = isYear
    ? `${calendarYear} 年共 ${dayCount} 个月节点，预算节奏仅按月视图计算`
    : (pacing
      ? `${budgetPrefix} ${formatYuan(monthAmount as string)}${usagePercent === null ? '' : ` · 已用 ${usagePercent.toFixed(1)}%`}`
      : trendDirection === 'income' ? '收入不计入预算'
      : monthBudget.state.status === 'error' ? monthBudget.state.message : `${budgetPrefix}未设置`);
  const periodTitle = isYear ? `${calendarYear} 年` : monthTitle(`${calendarMonth}-01`);
  // 验收要求注明时间范围与「每节点金额」的含义。
  const rangeNote = overview
    ? `${overview.start} 至 ${overview.endInclusive} · 每个节点为当${nodeUnit}${directionName}`
    : '';
  // 节点的人类可读标题：月视图到「11 月 13 日」，年视图到「2026 年 11 月」。
  const nodeTitle = (index: number) => (isYear
    ? `${calendarYear} 年 ${index + 1} 月`
    : dateTitle(overview?.trend[index]?.bucket ?? ''));
  const shiftPeriod = (delta: number) => {
    // 换年时保留月份，切回月视图仍停在原来那一月。
    setCalendarMonth(isYear
      ? `${Number(calendarYear) + delta}-${calendarMonth.slice(5, 7)}`
      : shiftMonth(calendarMonth, delta));
  };
  const totalsCells: { label: string; cents: number | null }[] = [
    { label: '支出', cents: totalsExpense },
    { label: '收入', cents: totalsIncome },
    { label: '结余', cents: totalsBalance },
  ];
  const selectedIndex = selectedDay === null ? -1
    : (overview?.trend.findIndex(point => point.bucket === selectedDay) ?? -1);
  const selectedCents = selectedIndex >= 0 ? days[selectedIndex] ?? 0 : null;
  const yuan = (cents: number) => (cents / 100).toFixed(2);
  const groups = useMemo(() => groupByDate(items).map(group => ({
    ...group, expense: dayTotals(group.items).expense,
  })), [items]);
  // PRD 月历周一起始：按当月 1 号的星期补前置空格。
  const calLead = (() => {
    const first = new Date(Date.UTC(
      Number(calendarMonth.slice(0, 4)), Number(calendarMonth.slice(5, 7)) - 1, 1)).getUTCDay();
    return (first + 6) % 7;
  })();
  const selectedCategory = detailCategoryId == null ? undefined : categoryOf(detailCategoryId);
  const activeCategory = detailCategoryId === null ? '未分类'
    : selectedCategory?.name ?? (detailCategoryId === undefined ? '全部分类' : '已选分类');
  const directionText = direction === 'all' ? '全部收支' : direction === 'income' ? '收入' : '支出';
  const summary = [
    direction !== 'all' && directionText,
    detailCategoryId !== undefined && activeCategory,
  ].filter(Boolean).join(' · ') || '全部';
  const rangeText = LEDGER_RANGE_OPTIONS.find(option => option.value === range)?.label ?? '本月';
  const bulkActionLabel = selectMode ? '取消批量删除' : '批量删除';
  const authenticated = state.status === 'authenticated';
  const waitingForView = tab === 'trend'
    ? !currentTrend || (!isYear && trendDirection === 'expense' && monthBudget.state.status === 'loading')
    : !filtersReady || !currentCategories || invalidCategory !== undefined ||
      (tab === 'detail' ? loading : !currentShare);
  const showLoading = state.status === 'restoring' || (authenticated && waitingForView);
  const openingTab = useTabPageLoading(focused, showLoading, !isDaily);
  useMainTabReady('Ledger', isMainTab && authenticated && filtersReady && !loading && Boolean(currentCategories));
  const showContent = authenticated && !showLoading;
  const filterDisabled = !showContent || (busy && selectMode);
  const loadingLabel = tab === 'trend' ? '正在读取统计…'
    : tab === 'category' ? '正在读取分类统计…' : '正在读取账单…';

  if (isDaily && !bounds) {
    return <Page title="当日账单"><Panel><Feedback text="日期无效，请返回月历重新选择" error />
      <Button title="返回月历" onPress={() => navigation.goBack()} /></Panel></Page>;
  }
  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <SafeAreaView edges={['top', 'left', 'right']} style={styles.flex}>
        <TabPageContent loading={openingTab} message={loadingLabel} color={colors.textSecondary}>
        <ScrollView
          ref={scroll}
          contentContainerStyle={styles.content}
          scrollEventThrottle={16}
          onScroll={({ nativeEvent }) => { scrollOffset.current = nativeEvent.contentOffset.y; }}
        >
          {isDaily ? (
            <Text accessibilityRole="header" style={styles.title}>{`${dateTitle(selectedDate)} · 当日明细`}</Text>
          ) : (
            <View style={styles.titleRow}>
              <Text accessibilityRole="header" style={styles.title}>账单</Text>
              <ReportExport />
            </View>
          )}
          {aiBasis ? (
            <>
              <Text style={styles.hint}>小禾回答的账单范围 · {aiBasis.startOn} 至 {aiBasis.endOn}</Text>
              <Button title="返回小禾" secondary onPress={() => navigation.goBack()} />
              <Button title="查看全部账单" secondary onPress={() => showMainTab('Ledger')} />
            </>
          ) : null}
          {isDaily ? <>
            <View style={[styles.toolbar, stackActions && styles.toolbarStack]}>
              <Button title="返回月历" grow={!stackActions} secondary onPress={() => navigation.goBack()} />
              <Button title="筛选" secondary compact grow={!stackActions}
                ref={filterTrigger} disabled={filterDisabled} onPress={() => setFilterOpen(true)} />
            </View>
            {showContent ? (
              <Text style={styles.hint}>仅查看 {selectedDate} · {direction === 'all' ? '全部收支' : direction === 'income' ? '仅收入' : '仅支出'} · {activeCategory}</Text>
            ) : null}
          </> : <>
            <Segmented colorScheme={appearance}
              label="账单视图"
              options={[
                { value: 'detail', label: '明细' },
                ...(!shareUnavailable ? [{ value: 'category' as const, label: '分类' }] : []),
                { value: 'trend', label: '趋势' },
              ]}
              value={tab}
              onChange={changeTab}
            />
            {showContent && tab === 'detail' ? (
              <Pressable
                ref={classificationTrigger}
                accessibilityRole="button"
                accessibilityLabel="自动分类"
                accessibilityHint={classification.active ? '打开自动分类进度' : '打开自动分类面板'}
                accessibilityState={{ busy: classification.active, expanded: classificationOpen }}
                onPress={() => setClassificationOpen(true)}
                style={({ pressed }) => [
                  ui.panel, styles.classificationCard,
                  pressed && styles.classificationCardPressed,
                ]}
              >
                <Text style={styles.classificationLabel} accessibilityLiveRegion="polite">
                  {classification.active ? '自动分类 · 进行中' : '自动分类'}
                </Text>
              </Pressable>
            ) : null}
            {showContent && shareUnavailable ? <Feedback text="当前服务暂不支持分类统计" /> : null}
          </>}

          {focused && showLoading && !openingTab ? (
            <XiaoheLoading message={loadingLabel} color={colors.textSecondary} />
          ) : null}

          {showContent && tab === 'detail' ? (
            <>
              {categoryDrilldown ? (
                <Button title="返回分类" secondary onPress={() => changeTab('category')} />
              ) : null}
              {listStatus === 'ready' ? <View style={styles.sum}>
                <Text style={styles.sumText}>
                  共 <Text style={styles.sumB}>{totalCount}</Text> 笔
                </Text>
                <Text style={styles.sumText}>
                  支出 <Text style={styles.sumB}>{formatYuan(totals.expense)}</Text>
                </Text>
                <Text style={styles.sumText}>
                  收入 <Text style={styles.sumB}>{formatYuan(totals.income)}</Text>
                </Text>
              </View> : null}
              {isDaily && listStatus === 'ready' ? <Text style={styles.hint}>已加载 {items.length} / {totalCount} 笔 · 合计包含当天全部筛选结果</Text> : null}

              {error ? (
                <>
                  <Feedback text={error} error />
                  <Button title="重试" secondary onPress={() => load('reset')} />
                </>
              ) : null}
              {listStatus === 'ready' && items.length === 0 ? emptyLedger : null}
              {listStatus === 'ready' && items.length > 0 ? (
                <View style={styles.bulkBar}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={bulkActionLabel}
                    accessibilityHint={selectMode ? '退出多选并清除勾选' : '进入账目多选模式'}
                    accessibilityState={{ disabled: busy }}
                    disabled={busy}
                    onPress={selectMode ? exitSelect : enterSelect}
                    style={({ pressed }) => [ui.textAction, (pressed || busy) && ui.disabled]}
                  >
                    <Text style={[ui.textActionLabel, { color: colors.primary }]}>{bulkActionLabel}</Text>
                  </Pressable>
                  {selectMode ? (
                    <>
                      <Text style={styles.bulkText} accessibilityLiveRegion="polite">已选 {picked.size} 条</Text>
                      <Button title="全选本页" compact secondary disabled={busy} onPress={pickAll} />
                      <Button
                        title={busy ? '正在删除…' : `删除 ${picked.size} 条`}
                        compact
                        disabled={busy || picked.size === 0}
                        onPress={() => setAskBulkDelete(true)}
                      />
                    </>
                  ) : null}
                </View>
              ) : null}
              {askBulkDelete ? (
                <View style={styles.bulkConfirm}>
                  <Text style={styles.bulkConfirmText}>
                    确定删除选中的 {picked.size} 条账单？删除后不可恢复。
                  </Text>
                  <View style={styles.bulkBar}>
                    <Button title="确认删除" grow disabled={busy} onPress={() => { removePicked().catch(() => undefined); }} />
                    <Button title="取消" secondary grow disabled={busy} onPress={() => setAskBulkDelete(false)} />
                  </View>
                </View>
              ) : null}
              {groups.map(group => {
                const expense = isDaily ? totals.expense : group.expense;
                return (
                  <View key={group.date}>
                    <View style={styles.dayHead}>
                      <Text style={styles.dayHeadText}>{shortDateTitle(group.date)}</Text>
                      <Text style={styles.dayHeadText}>
                        {expense !== '0.00' ? `支出 ${formatYuan(expense)}` : ''}
                      </Text>
                    </View>
                    <Panel solid style={styles.listPanel}>
                      {group.items.map((item, index) => (
                        <EntryRow
                          styles={styles}
                          key={item.id}
                          item={item}
                          category={categoryOf(item.categoryId)}
                          last={index === group.items.length - 1}
                          selectable={selectMode}
                          selected={picked.has(item.id)}
                          onPress={selectMode ? togglePick : openDetail}
                        />
                      ))}
                    </Panel>
                  </View>
                );
              })}
              {nextCursor && !error ? (
                <Button title={moreLoading ? '正在加载…' : '加载更多'} secondary
                  onPress={() => load('more', nextCursor)} busy={moreLoading} />
              ) : null}
            </>
          ) : null}

          {showContent && tab === 'category' ? (
            <>
              {currentShare?.status === 'error' ? (
                <>
                  <Feedback text={currentShare.message} error />
                  <Button title="重试" secondary onPress={loadShare} />
                </>
              ) : null}
              {share ? (
                <View style={styles.catsPanel} onLayout={restoreCategoryScroll}>
                  <Panel solid>
                    <View style={styles.catsSummary}>
                      <View style={styles.catsHead}>
                        <Text accessibilityRole="header" style={[ui.heading, styles.catsTitle]}>
                          {direction === 'all' ? '收支合计' : `${directionText}合计`}
                        </Text>
                        <Text style={styles.catsCount}>共 {share.categories.length} 类</Text>
                      </View>
                      <Text style={styles.catsTotal}>{formatYuan(share.total)}</Text>
                    </View>
                    {share.categories.length === 0 ? (
                      emptyLedger
                    ) : (
                      <View style={styles.shareList}>
                        {share.categories.map(item => {
                          const category = categoryOf(item.categoryId);
                          const name = item.categoryId === null ? null : category?.name ?? item.name ?? '未知分类';
                          return (
                            <ShareRow
                              styles={styles}
                              key={item.categoryId ?? 'none'}
                              item={{ ...item, name }}
                              category={category}
                              direction={queryDirection}
                              onPress={() => openCategoryDetail(item.categoryId)}
                            />
                          );
                        })}
                      </View>
                    )}
                  </Panel>
                </View>
              ) : null}
            </>
          ) : null}

          {showContent && tab === 'trend' ? (
            <>
              {trendError ? (
                <>
                  <Feedback text={trendError} error />
                  <Button title="重试" secondary onPress={loadTrend} />
                </>
              ) : null}
              <Panel solid style={styles.trendPanel}>
                <View style={styles.trendTabs}>
                  {(['expense', 'income'] as Direction[]).map(value => {
                    const active = trendDirection === value;
                    return (
                      <Pressable
                        key={value}
                        accessibilityRole="button"
                        accessibilityLabel={value === 'expense' ? '支出' : '收入'}
                        accessibilityHint="切换趋势方向"
                        accessibilityState={{ selected: active }}
                        onPress={() => setTrendDirection(value)}
                        style={[styles.trendTab, active && styles.trendTabActive]}
                      >
                        <Text style={[styles.trendTabText, active && styles.trendTabTextActive]}>
                          {value === 'expense' ? '支出' : '收入'}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <View style={styles.trendBody}>
                  <View style={styles.trendMonthNav}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={isYear ? '趋势上一年' : '趋势上个月'}
                      accessibilityHint={isYear ? '查看上一年' : '查看上个月'}
                      onPress={() => shiftPeriod(-1)}
                      style={styles.trendArrow}
                    >
                      <Text style={styles.trendArrowText}>‹</Text>
                    </Pressable>
                    <Text accessibilityRole="header" style={[ui.heading, styles.trendHeading]}>{periodTitle}</Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={isYear ? '趋势下一年' : '趋势下个月'}
                      accessibilityHint={canGoNext ? (isYear ? '查看下一年' : '查看下个月') : '已是最新周期'}
                      accessibilityState={{ disabled: !canGoNext }}
                      disabled={!canGoNext}
                      onPress={() => shiftPeriod(1)}
                      style={styles.trendArrow}
                    >
                      <Text style={[styles.trendArrowText, !canGoNext && styles.trendArrowDisabled]}>›</Text>
                    </Pressable>
                  </View>
                  <View style={styles.trendPeriods}>
                    {(['month', 'year'] as const).map(value => {
                      const active = trendPeriod === value;
                      return (
                        <Pressable
                          key={value}
                          accessibilityRole="button"
                          accessibilityLabel={`趋势周期：${value === 'month' ? '按月' : '按年'}`}
                          accessibilityHint="切换统计周期"
                          accessibilityState={{ selected: active }}
                          onPress={() => setTrendPeriod(value)}
                          style={[styles.trendPeriodButton, active && styles.trendPeriodButtonActive]}
                        >
                          <Text style={[styles.trendPeriodText, active && styles.trendPeriodTextActive]}>
                            {value === 'month' ? '月' : '年'}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <View style={styles.totalsRow}>
                    {totalsCells.map(cell => (
                      <View key={cell.label} style={styles.totalCell}>
                        <Text style={styles.totalCellLabel}>{cell.label}</Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.totalCellValue,
                            cell.cents !== null && cell.cents < 0 && styles.totalCellNegative,
                          ]}
                        >
                          {cell.cents === null ? '—' : formatYuan(yuan(cell.cents))}
                        </Text>
                      </View>
                    ))}
                  </View>
                  {paceDiff !== null ? (
                    <Text style={[styles.trendPaceChip, paceDiff < 0 && styles.trendPaceChipGood]}>
                      {paceDiff >= 0
                        ? `比预算节奏多花 ${formatYuan(yuan(paceDiff))}`
                        : `比预算节奏少花 ${formatYuan(yuan(Math.abs(paceDiff)))}`}
                    </Text>
                  ) : null}
                  <Text style={styles.trendBudget}>{budgetLine}</Text>
                  <View style={styles.trendViews}>
                    {(['daily', 'cumulative'] as const).map(view => {
                      const active = trendView === view;
                      const viewName = view === 'daily'
                        ? (isYear ? '每月' : '每日') : '累计';
                      return (
                        <Pressable
                          key={view}
                          accessibilityRole="button"
                          accessibilityLabel={`趋势视图：${viewName}`}
                          accessibilityHint="切换趋势视图"
                          accessibilityState={{ selected: active }}
                          onPress={() => setTrendView(view)}
                          style={[styles.trendViewButton, active && styles.trendViewButtonActive]}
                        >
                          <Text style={[styles.trendViewText, active && styles.trendViewTextActive]}>
                            {viewName}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {seriesBroken ? <Feedback text="统计数据格式异常，暂时无法绘制趋势" error /> : null}
                  {emptyPeriod ? (
                    <Feedback text={`${periodTitle}还没有记账`} />
                  ) : null}
                  {overview && !seriesBroken && series.length > 0 ? (
                    <>
                      <View style={[styles.chartBox, { aspectRatio: W / H }]}>
                        <Svg
                          width="100%" height="100%" viewBox={`0 0 ${W} ${H}`}
                          accessible
                          accessibilityHint="查看趋势图"
                          accessibilityLabel={`${periodTitle}${directionName}${trendView === 'daily' ? `${isYear ? '每月' : '每日'}金额` : `累计 ${formatYuan(yuan(runCents))}`}${rangeNote ? `，${rangeNote}` : ''}${trendView === 'daily' && dailyAverageCents !== null ? `，日均预算 ${formatYuan(yuan(dailyAverageCents))}` : ''}`}
                        >
                          <Defs>
                            <SvgGradient id="gArea" x1="0" y1="0" x2="0" y2="1">
                              <Stop offset="0" stopColor={colors.primary} stopOpacity="0.28" />
                              <Stop offset="1" stopColor={colors.primary} stopOpacity="0" />
                            </SvgGradient>
                          </Defs>
                          {yTicks.map(tick => (
                            <G key={`y-${tick}`}>
                              <SvgText
                                x={L - 5} y={chartY(tick * 100) + 3.5}
                                fill={colors.chartAxis} fontSize={labelSize} textAnchor="end"
                              >
                                {tick}
                              </SvgText>
                              <Line
                                x1={L} x2={W - R} y1={chartY(tick * 100)} y2={chartY(tick * 100)}
                                stroke={colors.chartGrid} strokeWidth={1}
                              />
                            </G>
                          ))}
                          {trendView === 'daily' ? (
                            <>
                              {dailyAverageCents !== null ? (
                                <G>
                                  <Line
                                    x1={L} x2={W - R}
                                    y1={chartY(dailyAverageCents)} y2={chartY(dailyAverageCents)}
                                    stroke={colors.textSecondary} strokeWidth={1.4}
                                    strokeDasharray="5 4" opacity={0.75}
                                  />
                                  <SvgText
                                    x={W - R} y={chartY(dailyAverageCents) - labelSize * 0.4}
                                    fill={colors.chartAxis} fontSize={labelSize} textAnchor="end"
                                  >
                                    {`日均 ${formatYuan(yuan(dailyAverageCents))}`}
                                  </SvgText>
                                </G>
                              ) : null}
                              {days.map((value, index) => {
                                const cents = value ?? 0;
                                if (cents <= 0) {
                                  return null;
                                }
                                const top = chartY(cents);
                                return (
                                  <Rect
                                    key={`bar-${index}`}
                                    x={chartX(index) - barWidth / 2}
                                    y={top}
                                    width={barWidth}
                                    height={Math.max(1, H - B - top)}
                                    rx={1.5}
                                    fill={barLabels.includes(index) ? colors.primary : colors.chartBarMuted}
                                    onPress={() => setSelectedDay(overview.trend[index].bucket)}
                                  />
                                );
                              })}
                              {barLabels.map(index => (
                                <SvgText
                                  key={`bar-label-${index}`}
                                  x={chartX(index)} y={chartY(days[index] ?? 0) - labelSize * 0.5}
                                  fill={chartHighlight} fontSize={labelSize} textAnchor="middle"
                                >
                                  {yuan(days[index] ?? 0).replace(/\.00$/, '')}
                                </SvgText>
                              ))}
                            </>
                          ) : (
                            <>
                              {cumArea ? <Path d={cumArea} fill="url(#gArea)" /> : null}
                              {cumPts ? (
                                <TrendLine key={`${calendarMonth}-${trendPeriod}-${trendDirection}`} points={cumPts} color={colors.primary} />
                              ) : null}
                              <Circle cx={chartX(throughIndex)} cy={chartY(runCents)} r={4.5}
                                fill={chartHighlight} stroke={colors.chartDotEdge} strokeWidth={2} />
                              <SvgText
                                x={chartX(throughIndex) - 6} y={chartY(runCents) - 6}
                                fill={chartHighlight} fontSize={labelSize} textAnchor="end"
                              >
                                {yuan(runCents)}
                              </SvgText>
                            </>
                          )}
                          {axisDays.map(day => (
                            <SvgText
                              key={`x-${day}`} x={chartX(day - 1)} y={H - 8}
                              fill={colors.chartAxis} fontSize={labelSize} textAnchor="middle"
                            >
                              {day}
                            </SvgText>
                          ))}
                          {trendView === 'daily' ? barDays.map(day => (
                            <SvgText
                              key={`bar-day-${day}`} x={chartX(day - 1)} y={H - 8}
                              fill={chartHighlight} fontSize={labelSize} textAnchor="middle"
                            >
                              {day}
                            </SvgText>
                          )) : null}
                          {/* 每根柱子一个透明热区：手指点得中，读屏也能逐个聚焦。 */}
                          {trendView === 'daily' ? days.map((value, index) => {
                            const cents = value ?? 0;
                            if (cents <= 0) {
                              return null;
                            }
                            return (
                              // SVG 元素不支持 accessibilityHint，改把操作写进 label。
                              // eslint-disable-next-line react-native-a11y/has-accessibility-hint
                              <Rect
                                key={`hit-${index}`}
                                x={chartX(index) - hitWidth / 2}
                                y={T}
                                width={hitWidth}
                                height={plotH}
                                fill="transparent"
                                onPress={() => setSelectedDay(overview.trend[index].bucket)}
                                accessible
                                accessibilityLabel={`${nodeTitle(index)}，${directionName} ${formatYuan(yuan(cents))}，点按查看详情`}
                              />
                            );
                          }) : null}
                        </Svg>
                      </View>
                      {/* 图形之外逐节点可读的数值，读屏不依赖图形也能拿到。 */}
                      <View style={styles.srSummary}>
                        {days.map((value, index) => {
                          const cents = value ?? 0;
                          if (cents <= 0) {
                            return null;
                          }
                          return (
                            <Text key={`sr-${index}`} style={styles.srText}>
                              {`${nodeTitle(index)}，${directionName} ${formatYuan(yuan(cents))}`}
                            </Text>
                          );
                        })}
                      </View>
                      <View style={styles.legend}>
                        {trendView === 'daily' ? (
                          <>
                            <Text style={styles.legendItem}>
                              {`■ ${isYear ? '每月' : '每日'}${directionName}`}
                            </Text>
                            {dailyAverageCents !== null ? (
                              <Text style={styles.legendItemMuted}>■ 日均预算</Text>
                            ) : null}
                          </>
                        ) : (
                          <Text style={styles.legendItem}>{cumLegend}</Text>
                        )}
                      </View>
                      {rangeNote ? <Text style={styles.rangeNote}>{rangeNote}</Text> : null}
                      {selectedCents !== null && selectedDay ? (
                        <Text style={styles.trendPick}>
                          {`${nodeTitle(selectedIndex)} · ${formatYuan(yuan(selectedCents))}`}
                        </Text>
                      ) : null}
                    </>
                  ) : null}
                </View>
              </Panel>
              {!isYear && calendarError ? <Feedback text={calendarError} error /> : null}
              {!isYear && calendar ? (
                <Panel solid style={styles.trendPanel}>
                  <View style={styles.calHead}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="上个月"
                      accessibilityHint="查看上个月"
                      onPress={() => setCalendarMonth(shiftMonth(calendarMonth, -1))}
                      style={styles.calArrow}
                    >
                      <Text style={styles.calArrowText}>‹</Text>
                    </Pressable>
                    <Text accessibilityRole="header" style={[ui.heading, styles.trendHeading]}>{monthTitle(`${calendarMonth}-01`)}</Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="下个月"
                      accessibilityHint={canGoNext ? '查看下个月' : '已是本月'}
                      accessibilityState={{ disabled: !canGoNext }}
                      disabled={!canGoNext}
                      onPress={() => setCalendarMonth(shiftMonth(calendarMonth, 1))}
                      style={styles.calArrow}
                    >
                      <Text style={[styles.calArrowText, !canGoNext && styles.calArrowDisabled]}>›</Text>
                    </Pressable>
                  </View>
                  <View style={styles.calendarRow}>
                    {['一', '二', '三', '四', '五', '六', '日'].map(day => (
                      <Text key={day} style={styles.calendarWeek}>{day}</Text>
                    ))}
                  </View>
                  <View style={styles.calendarGrid}>
                    {Array.from({ length: calLead }).map((_, index) => (
                      <View key={`lead-${index}`} style={styles.calendarCellBlank} />
                    ))}
                    {calendar.days.map(day => {
                      const dayDate = Number(day.date.slice(8));
                      // 0 元与缺省都不在格子里占位，避免出现「-0」。
                      const expenseText = Number(day.expense ?? 0) === 0 ? '' : compactYuan(day.expense);
                      const incomeText = Number(day.income ?? 0) === 0 ? '' : compactYuan(day.income);
                      const empty = !day.inRange || (expenseText === '' && incomeText === '');
                      return (
                        <Pressable
                          key={day.date}
                          accessibilityRole="button"
                          accessibilityLabel={`${dateTitle(day.date)}，${day.inRange ? `${day.expense ?? '0.00'} 元支出，${day.income ?? '0.00'} 元收入` : '筛选外'}`}
                          accessibilityHint="在明细中查看这一天"
                          onPress={() => {
                            setFilters(current => ({ ...current, range: 'custom', custom: { from: day.date, to: day.date } }));
                            setTab('detail');
                          }}
                          style={[styles.calendarCell, day.date === localDate() && styles.calendarCellToday]}
                        >
                          <Text style={[styles.calendarDayText, empty && styles.calendarDayMuted]}>{dayDate}</Text>
                          {expenseText ? (
                            <Text style={styles.calExpense}>-{expenseText}</Text>
                          ) : null}
                          {incomeText ? (
                            <Text style={styles.calIncome}>+{incomeText}</Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                </Panel>
              ) : null}
            </>
          ) : null}
        </ScrollView>
        {!isDaily ? (
          <FilterShortcut range={rangeText} direction={directionText} category={activeCategory} summary={summary}
            hidden={!showContent || tab === 'trend'} disabled={filterDisabled} expanded={filterOpen}
            triggerRef={filterTrigger} onPress={() => setFilterOpen(true)} />
        ) : null}
        </TabPageContent>
        {!isDaily ? <TabBar
          active="ledger" followHomeAppearance
          onHome={() => showMainTab('Home')}
          onLedger={() => undefined}
          onAi={() => aiBasis ? navigation.goBack() : showMainTab('AiChat')}
          onAdd={recorder.show}
          onImport={() => showMainTab('ImportBills')}
        /> : null}
      </SafeAreaView>

      {focused && classificationOpen ? <AutoClassificationSheet
        classification={classification} returnFocus={classificationTrigger}
        onClose={() => { classification.dismissCompleted(); setClassificationOpen(false); }}
      /> : null}
      {focused && filterOpen ? <LedgerFilterSheet
        filters={categoryDrilldown ? { ...filters, categoryId: detailCategoryId } : filters}
        categories={categories} date={isDaily ? selectedDate : undefined}
        categoryActions={recorder.categoryActions} onCategoryCreated={rememberCategory} onCategoryReload={loadCategories}
        returnFocus={filterTrigger} onApply={applyFilters} onClose={() => setFilterOpen(false)}
        onCalendar={isDaily ? undefined : () => { setFilterOpen(false); navigation.dispatch(CommonActions.navigate('Calendar')); }}
      /> : null}
      {selected ? (
        <EntryDetailSheet
          visible={focused && detailOpen}
          entry={selected}
          categories={categories}
          categoryActions={recorder.categoryActions}
          onCategoryCreated={rememberCategory}
          onCategoryReload={loadCategories}
          busy={busy}
          error={detailError}
          onClose={() => { setDetailOpen(false); setDetailError(''); }}
          onSave={saveDetail}
          onDelete={() => { setDetailOpen(false); setDeleteOpen(true); setDeleteError(''); }}
        />
      ) : null}
      {selected ? (
        <DeleteConfirmSheet
          visible={focused && deleteOpen}
          entry={selected}
          categoryLabel={categories.find(category => category.id === selected.categoryId)?.name}
          busy={busy}
          error={deleteError}
          onCancel={() => { setDeleteOpen(false); setDeleteError(''); setDetailOpen(true); }}
          onConfirm={confirmDelete}
        />
      ) : null}
      <AddEntryModal recorder={recorder} active={focused} />
      <Toast text={toast} colorScheme={appearance} />
    </View>
  );
}

const createStyles = (colors: SettingsPalette) => StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.md, gap: 8, flexGrow: 1 },
  title: { color: colors.text, fontSize: 24, fontWeight: '700', fontFamily: font, marginTop: 2, marginBottom: 4 },
  toolbar: { flexDirection: 'row', gap: spacing.sm },
  toolbarStack: { flexDirection: 'column' },
  classificationCard: {
    width: '100%', minHeight: 44, justifyContent: 'center',
    backgroundColor: themeColors.primaryHigh, borderColor: themeColors.primaryLow, borderRadius: radius.md,
    shadowColor: colors.shadow, paddingHorizontal: spacing.md, paddingVertical: spacing.sm + spacing.xs,
  },
  classificationCardPressed: { backgroundColor: themeColors.primary },
  classificationLabel: { color: themeColors.onPrimary, fontSize: typography.body, fontWeight: '700', fontFamily: font, textAlign: 'center' },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  trendPanel: { marginTop: spacing.xs },
  trendTabs: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  trendTab: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderBottomWidth: 3,
    borderColor: colors.transparent,
  },
  trendTabActive: { backgroundColor: colors.surfaceHigh, borderColor: colors.primary },
  trendTabText: { color: colors.textSecondary, fontSize: 14.5, fontWeight: '600' },
  trendTabTextActive: { color: colors.text, fontWeight: '700' },
  trendBody: { gap: spacing.xs },
  trendMonthNav: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2,
  },
  trendHeading: { color: colors.text, flexShrink: 1, textAlign: 'center' },
  trendArrow: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  trendArrowText: { color: colors.muted, fontSize: 18, fontWeight: '700' },
  trendArrowDisabled: { opacity: 0.3 },
  trendPaceChip: {
    color: colors.danger,
    backgroundColor: colors.dangerTint,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    fontSize: 12,
  },
  trendPaceChipGood: { color: colors.success, backgroundColor: colors.successTint },
  trendBudget: { color: colors.muted, fontSize: 12 },
  trendPeriods: { flexDirection: 'row', gap: 6, marginTop: 8 },
  trendPeriodButton: {
    paddingHorizontal: 14,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
  },
  trendPeriodButtonActive: { backgroundColor: colors.primaryTint, borderColor: colors.primary },
  trendPeriodText: { color: colors.muted, fontSize: 12 },
  trendPeriodTextActive: { color: colors.primary, fontWeight: '700' },
  totalsRow: { flexDirection: 'row', marginTop: 10, marginBottom: 2 },
  totalCell: { flex: 1 },
  totalCellLabel: { color: colors.muted, fontSize: 11 },
  totalCellValue: { color: colors.text, fontSize: 17, fontWeight: '700', marginTop: 2 },
  totalCellNegative: { color: colors.dangerText },
  rangeNote: { color: colors.muted, fontSize: 10.5, marginTop: 4 },
  // 视觉隐藏但保留在无障碍树里，读屏可逐节点朗读数值。
  srSummary: {
    position: 'absolute', left: -10000, top: 0, width: 1, height: 1, overflow: 'hidden',
  },
  srText: { color: colors.muted, fontSize: 12 },
  trendViews: { flexDirection: 'row', gap: 6, marginTop: 6, marginBottom: 2 },
  trendViewButton: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6 },
  trendViewButtonActive: { backgroundColor: colors.primaryTint },
  trendViewText: { color: colors.muted, fontSize: 12 },
  trendViewTextActive: { color: colors.primary, fontWeight: '700' },
  trendPick: { color: colors.muted, fontSize: 12, marginTop: 2 },
  chartBox: { width: '100%', aspectRatio: 2, marginTop: 8 },
  legend: { flexDirection: 'row', gap: 16, marginTop: 6 },
  legendItem: { color: colors.muted, fontSize: 12 },
  legendItemMuted: { color: colors.muted, fontSize: 12 },
  calendarCellBlank: { width: '14.2857%' },
  calHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  calArrow: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  calArrowText: { color: colors.muted, fontSize: 18, fontWeight: '700' },
  calArrowDisabled: { opacity: 0.3 },
  sum: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 6,
    flexWrap: 'wrap',
    paddingTop: 4,
    paddingHorizontal: 4,
  },
  sumText: { color: colors.textSecondary, fontSize: 13, fontFamily: font },
  sumB: { color: colors.text, fontSize: 15, fontWeight: '700', fontFamily: font },
  dayHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 8,
    marginHorizontal: 4,
    marginBottom: 0,
  },
  dayHeadText: { color: colors.muted, fontSize: 12.5, fontFamily: font },
  listPanel: { marginTop: spacing.xs, paddingVertical: 0, gap: 0 },
  rec: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 11 },
  recDivider: { borderBottomWidth: 1, borderBottomColor: colors.chartGrid },
  recMain: { flex: 1, minWidth: 0 },
  recTitle: { color: colors.text, fontSize: 15, fontWeight: '600', fontFamily: font },
  recSub: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5, marginTop: 3 },
  recSubText: { color: colors.muted, fontSize: 12, fontFamily: font },
  recAmount: { color: colors.text, fontSize: 17, fontWeight: '600', fontFamily: font },
  bulkBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  bulkText: { color: colors.textSecondary, fontSize: 13, fontFamily: font },
  bulkConfirm: {
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderHigh,
    backgroundColor: colors.surface,
  },
  bulkConfirmText: { color: colors.text, fontSize: 14, fontFamily: font },
  summary: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.md, paddingVertical: spacing.sm, borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border },
  summaryCount: { color: colors.text, fontSize: typography.form, fontWeight: '700' },
  summaryExpense: { color: colors.dangerText, fontSize: typography.caption },
  summaryIncome: { color: colors.success, fontSize: typography.caption },
  empty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  emptyTitle: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
  emptyHint: { color: colors.muted, fontSize: typography.small, textAlign: 'center' },
  groupHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: spacing.sm },
  groupDate: { color: colors.textSecondary, fontSize: typography.small, fontWeight: '700' },
  groupTotal: { color: colors.muted, fontSize: typography.chip },
  entryRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border },
  entryMain: { flex: 1, minWidth: 0 },
  catsPanel: { marginTop: spacing.xs },
  catsSummary: { gap: spacing.sm },
  catsHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', columnGap: spacing.sm },
  catsTitle: { color: colors.text, flexShrink: 1 },
  catsCount: { color: colors.muted, fontSize: typography.small, fontFamily: font },
  catsTotal: { color: colors.text, fontSize: typography.headline, fontWeight: '800', fontFamily: font },
  entryTitle: { color: colors.text, fontSize: typography.caption, fontWeight: '600', fontFamily: font },
  entryTags: { color: colors.textSecondary, fontSize: typography.caption, marginTop: 2, fontFamily: font },
  entryAmount: { color: colors.text, fontSize: typography.caption + 0.5, fontWeight: '700' },
  incomeText: { color: colors.success },
  shareList: { gap: spacing.md },
  shareRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  shareHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', columnGap: spacing.sm },
  shareText: { flexShrink: 1 },
  shareTrack: { height: 10, borderRadius: 6, backgroundColor: colors.barTrack, marginTop: 6, overflow: 'hidden' },
  shareFill: { height: 10, borderRadius: 6, backgroundColor: colors.primary },
  monthArrow: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, backgroundColor: colors.surface },
  monthArrowText: { color: colors.primary, fontSize: typography.heading, fontWeight: '700' },
  monthTitle: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
  trendBox: { height: 96, flexDirection: 'row', alignItems: 'flex-end', gap: 3, paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border },
  trendBarWrap: { flex: 1, justifyContent: 'flex-end' },
  trendBar: { backgroundColor: colors.primary, borderRadius: 2 },
  trendLegend: { position: 'absolute', right: 0, top: 0 },
  legendText: { color: colors.muted, fontSize: typography.chip },
  paceLine: {
    position: 'absolute', left: 0, right: 0, borderTopWidth: 1,
    borderStyle: 'dashed', borderColor: colors.muted,
  },
  calendarRow: { flexDirection: 'row' },
  calendarWeek: { flex: 1, textAlign: 'center', color: colors.muted, fontSize: typography.chip },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarCell: {
    width: '14.2857%',
    minHeight: 56,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.transparent,
  },
  calendarCellToday: { borderColor: colors.primary, backgroundColor: colors.selectionTint },
  calExpense: { color: colors.dangerText, fontSize: 10.5, lineHeight: 12 },
  calIncome: { color: colors.success, fontSize: 10.5, lineHeight: 12 },
  calendarDayText: { color: colors.text, fontSize: typography.chip },
  calendarDayMuted: { color: colors.muted },
  calendarAmount: { color: colors.primary, fontSize: 9 },
  pace: { padding: spacing.sm, borderRadius: radius.md, backgroundColor: colors.surface, gap: 2 },
  paceText: { color: colors.warning, fontSize: typography.caption, fontWeight: '700' },
  hint: { color: colors.muted, fontSize: typography.small },
});
