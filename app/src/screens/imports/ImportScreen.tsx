import {
  type ComponentRef,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useIsFocused } from '@react-navigation/native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '../../auth/context';
import receiptTug from '../../assets/import-a-receipt-tug.png';
import { Button, Feedback, Panel, ui } from '../../components/AccountUI';
import { CheckboxMark } from '../../components/CheckboxMark';
import { Chip, Segmented, TabBar } from '../../components/HomeParts';
import { Sheet } from '../../components/Sheet';
import { TabPageContent, useTabPageLoading } from '../../components/TabPageContent';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { darkHomeColors } from '../../theme/homeColors';
import {
  SettingsAppearanceProvider,
  type SettingsPalette,
  useSettingsAppearance,
} from '../../theme/settingsAppearance';
import { radius, spacing, typography } from '../../theme/tokens';
import { AddEntryModal } from '../ledger/AddEntryModal';
import { useAddEntry } from '../ledger/useAddEntry';
import type { ImportRow, PreviewFilter, RowChoice } from './importApi';
import {
  confirmAction,
  reviewProgress,
  type ReviewCounts,
} from './importProgress';
import { useImportPreview } from './useImportPreview';
import { ImportRowEditor } from './ImportRowEditor';
import { ImportConfirmationPanel } from './ImportConfirmationPanel';
import { useImportConfirmation } from './useImportConfirmation';

type Props = NativeStackScreenProps<RootStackParamList, 'ImportBills'>;
type ImportStyles = ReturnType<typeof createStyles>;
type RowButtonRef = RefObject<ComponentRef<typeof Pressable> | null>;
type RowSheet = { row: ImportRow; returnFocus: RowButtonRef; mode: 'details' | 'edit' };

const steps = ['选择来源', '预览核对', '完成'];
const problems: Record<string, string> = {
  NEUTRAL_CONFIRMATION_REQUIRED: '此记录不计收支，需核对',
  REFUND_CONFIRMATION_REQUIRED: '退款记录需核对',
  UNSUPPORTED_STATUS: '原始交易状态需核对',
  INVALID_AMOUNT: '金额格式无效',
  INVALID_REFUND_AMOUNT: '退款金额格式无效',
  INVALID_DATE: '交易日期无效',
  INVALID_DIRECTION: '收支方向无效',
  INVALID_TRANSACTION_ID: '交易单号无效',
  MISSING_TRANSACTION_TYPE: '缺少交易类型',
  FORMULA_NOT_ALLOWED: '包含公式单元格',
  INVALID_CELL_TYPE: '单元格格式不受支持',
  INVALID_MERCHANT: '交易对象格式无效',
  INVALID_NOTE: '备注格式无效',
  UNPROVEN_IDENTIFIER_PRECISION: '订单号精度无法核对',
  INVALID_MERCHANT_ORDER_ID: '商户单号格式无效',
};

function ImportSteps({ active, styles }: { active: number; styles: ImportStyles }) {
  const { appearance, palette } = useSettingsAppearance();
  const activeFill = appearance === 'light'
    ? [palette.primaryTint, palette.primaryLow]
    : [palette.primaryHigh, palette.primary];
  return (
    <View
      accessible
      accessibilityHint="显示导入进度"
      accessibilityLabel={`第 ${active + 1} 步，共 3 步，${steps[active]}`}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View style={styles.stepTrack}>
          {steps.map((label, index) => {
            const complete = index <= active;
            return (
              <View key={label} style={styles.step}>
                <View style={styles.stepMarker}>
                  <View
                    style={[
                      styles.railSegment,
                      complete && styles.activeRail,
                      index === 0 && styles.hiddenRail,
                    ]}
                  />
                  <LinearGradient
                    colors={complete ? activeFill : [palette.surface, palette.surface]}
                    style={[styles.stepNode, complete && styles.activeNode]}
                  >
                    <Text style={[styles.stepNumber, complete && styles.activeNumber]}>
                      {index + 1}
                    </Text>
                  </LinearGradient>
                  <View
                    style={[
                      styles.railSegment,
                      index < active && styles.activeRail,
                      index === steps.length - 1 && styles.hiddenRail,
                    ]}
                  />
                </View>
                <Text style={styles.stepLabel}>{label}</Text>
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );
}

function amountText(row: ImportRow) {
  if (row.review?.effective.amount) return `¥${row.review.effective.amount}`;
  const minor = row.normalized?.amountMinor;
  if (minor == null)
    return row.sourceFields?.amount
      ? `原始金额 ${row.sourceFields.amount}`
      : '金额未识别';
  const padded = minor.padStart(3, '0');
  return `${row.review ? '原始金额 ' : ''}¥${padded.slice(
    0,
    -2,
  )}.${padded.slice(-2)}`;
}

function rowName(row: ImportRow) {
  if (row.review?.effective.merchant) return row.review.effective.merchant;
  if (row.review?.explicit) return '未填写交易对象';
  return row.normalized?.merchant || row.sourceFields?.merchant || '交易对象未识别';
}

function rowDate(row: ImportRow) {
  return row.review?.effective.occurredOn ?? row.normalized?.occurredOn ?? row.sourceTime?.slice(0, 10);
}

function rowReasons(row: ImportRow) {
  const reasons = new Set<string>();
  const duplicate = row.review?.duplicate;
  if (duplicate) {
    reasons.add(duplicate.reason === 'in_file'
      ? '同一文件内已有相同交易单号'
      : '账本中已有相同交易单号');
  }
  for (const problem of row.problems) {
    reasons.add(problems[problem.code] ?? '记录需核对');
  }
  if (row.review?.blockers.includes('CATEGORY_UNAVAILABLE')) {
    reasons.add('分类已不可用，请重新选择');
  }
  if (!reasons.size && row.kind !== 'ready') reasons.add('记录需核对');
  return [...reasons];
}

function PreviewRow({
  row,
  styles,
  showDivider,
  selected,
  onToggle,
  onOpen,
}: {
  row: ImportRow;
  styles: ImportStyles;
  showDivider: boolean;
  selected?: boolean;
  onToggle?: () => void;
  onOpen: (returnFocus: RowButtonRef) => void;
}) {
  const trigger = useRef<ComponentRef<typeof Pressable>>(null);
  const [problem] = rowReasons(row);
  const name = rowName(row);
  const amount = amountText(row);
  const date = rowDate(row) ?? '日期未识别';
  return (
    <View style={[styles.row, showDivider && styles.rowDivider]}>
      {row.review ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected, disabled: !onToggle }}
          accessibilityLabel={`勾选第 ${row.source.row} 行`}
          accessibilityHint="勾选或取消这一行，用于批量处理"
          onPress={onToggle}
          disabled={!onToggle}
          style={styles.checkboxTarget}
        >
          <CheckboxMark checked={selected === true} />
        </Pressable>
      ) : null}
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={`查看第 ${row.source.row} 行详情：${name}，${amount}，${date}${problem ? `，${problem}` : ''}`}
        accessibilityHint="打开交易详情和处理选项"
        onPress={() => onOpen(trigger)}
        style={({ pressed }) => [styles.rowButton, pressed && ui.disabled]}
      >
        <View style={styles.rowHeading}>
          <Text numberOfLines={1} style={styles.rowName}>{name}</Text>
          <Text numberOfLines={1} style={styles.rowAmount}>{amount}</Text>
        </View>
        <View style={styles.rowPreviewMeta}>
          <Text style={styles.rowDate}>{date}</Text>
          {problem ? <Text numberOfLines={2} style={styles.rowProblem}>{problem}</Text> : null}
        </View>
      </Pressable>
    </View>
  );
}

function ImportRowDetails({ row, styles }: { row: ImportRow; styles: ImportStyles }) {
  const { review } = row;
  const duplicate = review?.duplicate;
  const transactionType = row.normalized?.transactionType ?? row.sourceFields?.transactionType;
  const direction = review?.effective.direction ?? row.normalized?.direction;
  const directionText = direction === 'income' ? '收入' : direction === 'expense' ? '支出' : row.sourceFields?.direction;
  const originalStatus = row.normalized?.status ?? row.sourceFields?.status;
  return (
    <>
      <View style={[styles.rowHeading, styles.detailHeading]}>
        <Text style={styles.merchant}>{rowName(row)}</Text>
        <Text style={styles.amount}>{amountText(row)}</Text>
      </View>
      <View style={styles.rowMeta}>
        {duplicate ? <Chip tone="red" text="疑似重复" /> : null}
        {review?.auto ? (
          <Chip tone="gold" text="已自动确认" />
        ) : review?.explicit && review.decision === 'skip' ? (
          <Chip text="你已跳过" />
        ) : review?.explicit && review.decision === 'include' ? (
          <Chip tone="green" text="你已选入账" />
        ) : !duplicate && review?.decision === 'include' ? (
          <Chip tone="gold" text="将入账" />
        ) : duplicate ? null : (
          <Chip tone="gold" text="待核对" />
        )}
      </View>
      <View style={styles.rowDetails}>
        <Text style={styles.detail}>交易日期：{rowDate(row) ?? '未识别'}</Text>
        <Text style={styles.detail}>交易类型：{transactionType || '未识别'}</Text>
        <Text style={styles.detail}>收支方向：{directionText || '未识别'}</Text>
        <Text style={styles.detail}>分类：{review?.effective.categoryId ? '已分类' : '未分类'}</Text>
        <Text style={styles.detail}>{row.source.sheet} · Excel 第 {row.source.row} 行</Text>
        <Text style={styles.detail}>原始状态：{originalStatus || '未识别'}</Text>
        {review?.effective.note ? (
          <Text style={styles.detail}>备注：{review.effective.note}</Text>
        ) : null}
        {review?.merchantAlias ? (
          <Text style={styles.detail}>已匹配个人别名 · {review.merchantAlias.merchant}</Text>
        ) : null}
        {rowReasons(row).map(reason => (
          <Text key={reason} style={styles.reason}>{reason}</Text>
        ))}
      </View>
    </>
  );
}

function ImportRowActions({ row, styles, disabled, onEdit, onSave }: {
  row: ImportRow;
  styles: ImportStyles;
  disabled: boolean;
  onEdit: () => void;
  onSave: (choice: RowChoice) => void;
}) {
  const { review, source } = row;
  if (!review) return null;
  const { blockers, decision, duplicate, eligible, explicit } = review;
  const canInclude = (!explicit || decision === 'skip') &&
    (eligible || (duplicate && blockers.length === 1 && blockers[0] === 'DUPLICATE_NOT_OVERRIDDEN'));
  const canEdit = !blockers.some(code => code === 'SOURCE_ID_INVALID' || code === 'UNCORRECTABLE_PROBLEM');
  const canSkip = !explicit || decision !== 'skip';
  return (
    <>
      {canInclude ? (
        <Button
          title={duplicate ? `第 ${source.row} 行：保留并计入` : `第 ${source.row} 行选为入账`}
          onPress={() => onSave({ decision: 'include', ...(duplicate ? { duplicateOverride: true } : {}) })}
          disabled={disabled}
          secondary
        />
      ) : null}
      {canEdit || canSkip ? (
        <View style={styles.previewActions}>
          {canEdit ? (
            <Button title={`处理第 ${source.row} 行`} onPress={onEdit} disabled={disabled} secondary grow />
          ) : null}
          {canSkip ? (
            <Button
              title={`跳过第 ${source.row} 行`}
              onPress={() => onSave({ decision: 'skip' })}
              disabled={disabled}
              secondary
              grow
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function ReviewSummary({
  review,
  styles,
}: {
  review: ReviewCounts;
  styles: ImportStyles;
}) {
  const pending = [
    { label: '疑似重复', count: review.pendingDuplicate },
    { label: '需补确认', count: review.pendingConfirmation },
    { label: '无法解析', count: review.pendingInvalid },
  ].filter(part => part.count > 0);
  if (pending.length === 0) return null;

  return (
    <View style={styles.summary} accessibilityLiveRegion="polite">
      {pending.map(({ label, count }) => (
        <Text key={label} style={styles.summaryPending}>
          {`${label} ${count}`}
        </Text>
      ))}
    </View>
  );
}

export function ImportScreen(props: Props) {
  return (
    <SettingsAppearanceProvider>
      <ImportPage {...props} />
    </SettingsAppearanceProvider>
  );
}

function ImportPage({ navigation }: Props) {
  const focused = useIsFocused();
  const { appearance, palette } = useSettingsAppearance();
  const dark = appearance === 'dark';
  const styles = useMemo(() => createStyles(palette, dark), [palette, dark]);
  const { manager, state: session } = useSession();
  const recorder = useAddEntry();
  const flow = useImportPreview(manager, session.userId);
  const openingTab = useTabPageLoading(focused, flow.aliasStorage === 'loading');
  const confirmation = useImportConfirmation(manager, session.userId ?? '');
  const showingConfirmation = confirmation.state.stage !== 'idle';
  const goHome = () => navigation.popTo('Home');
  const { state, busy, filter, pageLoading } = flow;
  const [rowSheet, setRowSheet] = useState<RowSheet>();
  // #94: tick rows to skip them in one go; 全选 covers every row the review list still asks about.
  const [picked, setPicked] = useState<Set<number>>(() => new Set());
  const [pickAll, setPickAll] = useState(false);
  // 全选之后又取消的那几行；全选 + 排除 = “除这些之外全跳”。
  const [excluded, setExcluded] = useState<Set<number>>(() => new Set());
  const [bulkNotice, setBulkNotice] = useState<string>();
  const previewKey = state.preview
    ? `${state.preview.id}:${state.preview.version}`
    : '';
  useEffect(() => {
    setPicked(new Set());
    setExcluded(new Set());
    setPickAll(false);
  }, [previewKey]);
  // 全选的作用范围是当前页签，换页签就清空，避免“看着没勾却被处理”。
  useEffect(() => {
    setPicked(new Set());
    setExcluded(new Set());
    setPickAll(false);
    setBulkNotice(undefined);
  }, [filter]);
  const preview = state.preview;
  const activeRow = rowSheet && preview?.rows.includes(rowSheet.row) ? rowSheet.row : undefined;
  const feedbackInSheet = activeRow &&
    (state.rowErrorOrdinal === undefined || state.rowErrorOrdinal === activeRow.ordinal);
  const retryTitle = state.retry === 'row'
    ? state.rowErrorOrdinal === undefined ? '核对原别名保存结果' : '重试保存此行'
    : '重试';
  const pagination = preview?.pagination;
  const page = pagination?.page;
  const totalPages = pagination
    ? Math.ceil(pagination.totalRows / pagination.limit)
    : 0;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [page, filter]);
  useEffect(() => {
    setRowSheet(undefined);
  }, [preview]);
  const loading = state.stage === 'upload' || state.stage === 'parse';
  const choosingFile = !preview && !loading;
  const editingDisabled =
    busy ||
    flow.aliasStorage !== 'ready' ||
    state.retry === 'row' ||
    state.retry === 'read';
  const review = preview?.summary?.review;
  // #94: confirmation needs an explicit decision on every row, so anything undecided blocks it.
  const progress = review ? reviewProgress(review) : undefined;
  const pendingTotal = progress?.remaining ?? 0;
  const pendingAuto = progress?.pendingAuto ?? 0;
  const hasReviewRows = (pagination?.reviewRows ?? 0) > 0;
  const showReviewSummary = filter === 'review' && hasReviewRows;
  const showApplyDefaults = pendingAuto > 0 &&
    (showReviewSummary || (filter === 'auto' && !hasReviewRows));
  const action = progress ? confirmAction(progress) : 'blocked';
  // 已确认 = 用户表过态的行（确认入账或被跳过），两种都能在「已确认」里改回。
  const autoCount = review?.autoInclude ?? 0;
  const confirmedTotal = (review?.userInclude ?? 0) + (review?.skip ?? 0);
  // 全选覆盖的是当前页签的整份列表（跨页），数量取服务端计数，不是当前页行数。
  const tabTotal =
    filter === 'review'
      ? preview?.pagination.reviewRows ?? 0
      : filter === 'auto'
      ? autoCount
      : confirmedTotal;
  const pickedCount = pickAll ? Math.max(0, tabTotal - excluded.size) : picked.size;
  const selectAllDisabled = editingDisabled || tabTotal === 0;
  const decide = (decision: 'include' | 'skip') => {
    setBulkNotice(undefined);
    return flow
      .decideMany(
        decision,
        pickAll
          ? {
              scope: filter,
              ...(excluded.size > 0 ? { except: [...excluded] } : {}),
            }
          : { ordinals: [...picked] },
      )
      .then(result => {
        setPicked(new Set());
        setExcluded(new Set());
        setPickAll(false);
        if (result && result.blocked > 0) {
          setBulkNotice(`有 ${result.blocked} 行还有阻断项，未按确认处理`);
        }
      });
  };

  return (
    <LinearGradient
      colors={dark
        ? [darkHomeColors.background, darkHomeColors.backgroundEnd]
        : [palette.background, palette.backgroundDeep]}
      locations={[0.25, 1]}
      style={ui.flex}
    >
      <SafeAreaView edges={['top', 'left', 'right']} style={ui.flex}>
        <TabPageContent loading={openingTab} message="正在打开导入…" color={palette.textSecondary}
          style={[ui.page, styles.workspace]}>
          <Text accessibilityRole="header" style={[ui.title, { color: palette.text }]}>
            导入账单
          </Text>
          <ImportSteps
            styles={styles}
            active={
              confirmation.state.stage === 'result'
                ? 2
                : preview || showingConfirmation
                ? 1
                : 0
            }
          />
          {!showingConfirmation && preview ? (
            <Segmented<PreviewFilter>
              label="预览筛选"
              options={[
                { value: 'auto', label: `自动 (${autoCount})` },
                {
                  value: 'review',
                  label: `待核对 (${preview.pagination.reviewRows})`,
                },
                {
                  value: 'confirmed',
                  label: `已确认 (${confirmedTotal})`,
                },
              ]}
              value={filter}
              onChange={flow.setFilter}
              disabled={editingDisabled}
              filledSelection
            />
          ) : null}
          {showingConfirmation ? (
            <ScrollView style={styles.viewport} keyboardShouldPersistTaps="handled">
              <ImportConfirmationPanel
                confirmation={confirmation}
                onReturn={(request, refresh) => {
                  if (refresh) flow.refresh(request);
                  else flow.reset();
                }}
                onLedger={dateRange => {
                  if (dateRange) navigation.push('Ledger', { importedRange: dateRange });
                  else navigation.navigate('Ledger');
                }}
                onHome={goHome}
              />
            </ScrollView>
          ) : (
            <Panel solid style={styles.billPanel}>
              <ScrollView
                ref={scroll}
                style={styles.viewport}
                contentContainerStyle={[styles.billContent, choosingFile && styles.filePickerContent]}
                keyboardShouldPersistTaps="handled"
                persistentScrollbar={!!preview}
                indicatorStyle={dark ? 'white' : 'black'}
              >
                {review && preview?.rows.length ? (
                  <View style={styles.bulkHeader}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: selectAllDisabled, selected: pickAll }}
                      onPress={() => {
                        setPickAll(!pickAll);
                        setPicked(new Set());
                        setExcluded(new Set());
                      }}
                      disabled={selectAllDisabled}
                      style={({ pressed }) => [
                        ui.textAction,
                        (pressed || selectAllDisabled) && ui.disabled,
                      ]}
                    >
                      <Text style={[ui.textActionLabel, { color: palette.primary }]}>
                        {pickAll ? '不全选' : `全选 (${tabTotal})`}
                      </Text>
                    </Pressable>
                    {pickedCount > 0 ? (
                      <Text style={styles.selectionStatus} accessibilityLiveRegion="polite">
                        已勾选 {pickedCount} 行
                        {pickAll && excluded.size > 0
                          ? `（全选 ${tabTotal} 行，已取消 ${excluded.size} 行）`
                          : ''}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
                {confirmation.state.stage === 'idle' &&
                confirmation.state.message ? (
                  <Feedback text={confirmation.state.message} error />
                ) : null}
                {flow.aliasStorage === 'loading' ? (
                  <Feedback text="正在读取个人别名保存记录…" />
                ) : null}
                {flow.aliasStorage === 'error' ? (
                  <Panel>
                    <Feedback text="无法安全读取或保存个人别名请求" error />
                    <Button
                      title="重试读取别名保存记录"
                      onPress={flow.retryAliasStorage}
                    />
                  </Panel>
                ) : null}
                {loading ? (
                  <Text
                    accessibilityRole="header"
                    accessibilityLiveRegion="polite"
                    style={styles.heading}
                  >
                    {state.stage === 'upload' ? '正在上传并解析账单…' : '正在读取账单预览…'}
                  </Text>
                ) : null}
                {preview ? (
                  <>
                    {preview.duplicateDetection === 'unavailable' ? (
                      <Feedback text="暂时无法核对疑似重复记录" />
                    ) : null}
                    {preview.selection && preview.selection.count > 0 ? (
                      <Text
                        style={styles.detail}
                        accessibilityLiveRegion="polite"
                      >
                        已选 {preview.selection.count} 行 · 收入 ¥
                        {preview.selection.income} · 支出 ¥
                        {preview.selection.expense}
                      </Text>
                    ) : null}
                    {showReviewSummary && review ? (
                      <ReviewSummary styles={styles} review={review} />
                    ) : null}
                    {showReviewSummary && progress && progress.pendingEdited > 0 ? (
                      <Text style={styles.detail}>
                        你改过但没选入账的 {progress.pendingEdited} 行需要在下方逐行选定
                      </Text>
                    ) : null}
                    {showApplyDefaults ? (
                      <>
                        <Text style={styles.detail}>
                          其余 {pendingAuto} 行没有异常，可一次按默认规则确认
                        </Text>
                        <Button
                          title={`自动确认这 ${pendingAuto} 行`}
                          onPress={flow.applyDefaults}
                          disabled={editingDisabled}
                          secondary
                        />
                      </>
                    ) : null}
                    {state.aliasNotice ? (
                      <Feedback text={state.aliasNotice} />
                    ) : null}
                    {preview.rows.length ? (
                      <View>
                        {preview.rows.map((row, index) => (
                          <PreviewRow
                            key={row.ordinal}
                            styles={styles}
                            row={row}
                            showDivider={index > 0}
                            selected={pickAll ? !excluded.has(row.ordinal) : picked.has(row.ordinal)}
                            onToggle={row.review ? () =>
                              (pickAll ? setExcluded : setPicked)(previous => {
                                const next = new Set(previous);
                                if (next.has(row.ordinal)) next.delete(row.ordinal);
                                else next.add(row.ordinal);
                                return next;
                              }) : undefined}
                            onOpen={returnFocus => setRowSheet({ row, returnFocus, mode: 'details' })}
                          />
                        ))}
                      </View>
                    ) : (
                      <Feedback
                        text={
                          filter === 'review'
                            ? '没有待核对记录'
                            : filter === 'auto'
                            ? '还没有自动确认的行'
                            : '该账单没有可预览的记录'
                        }
                      />
                    )}
                    <Text
                      style={styles.pageSummary}
                      accessibilityLiveRegion="polite"
                    >
                      共 {preview.pagination.totalRows} 行
                      {totalPages > 0
                        ? ` · 第 ${preview.pagination.page} / ${totalPages} 页`
                        : ''}
                    </Text>
                    {totalPages > 1 ? (
                      <View style={styles.previewActions}>
                        <Button
                          title="上一页"
                          onPress={() =>
                            flow.goToPage(preview.pagination.page - 1)
                          }
                          secondary
                          grow
                          disabled={
                            editingDisabled || preview.pagination.page === 1
                          }
                        />
                        <Button
                          title="下一页"
                          onPress={() =>
                            flow.goToPage(preview.pagination.page + 1)
                          }
                          secondary
                          grow
                          disabled={
                            editingDisabled ||
                            preview.pagination.page === totalPages
                          }
                        />
                      </View>
                    ) : null}
                  </>
                ) : null}
                {choosingFile ? (
                  <View style={styles.filePicker}>
                    <Image source={receiptTug} resizeMode="contain" style={styles.filePickerArt}
                      accessibilityIgnoresInvertColors accessible={false} importantForAccessibility="no" />
                    <Button
                      title="选择微信账单"
                      onPress={flow.choose}
                      busy={busy}
                      disabled={editingDisabled}
                    />
                    <Text style={[styles.detail, styles.filePickerHint]}>
                      预览核对后入账
                    </Text>
                  </View>
                ) : null}
                {state.message && !feedbackInSheet ? (
                  <Feedback text={state.message} error={!busy} />
                ) : null}
                {state.retry && !feedbackInSheet ? (
                  <Button
                    title={retryTitle}
                    onPress={flow.retry}
                    secondary
                    disabled={busy}
                  />
                ) : null}
              </ScrollView>
              {preview && (pickedCount > 0 || bulkNotice) ? (
                <View style={styles.bulkFooter}>
                  {bulkNotice ? <Feedback text={bulkNotice} /> : null}
                  {pickedCount > 0 ? (
                    <View style={styles.previewActions}>
                      <Button
                        title={`确认这 ${pickedCount} 行`}
                        onPress={() => decide('include')}
                        disabled={editingDisabled}
                        grow
                        compact
                      />
                      <Button
                        title={`跳过这 ${pickedCount} 行`}
                        onPress={() => decide('skip')}
                        disabled={editingDisabled}
                        secondary
                        grow
                        compact
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
            </Panel>
          )}
          {!showingConfirmation && preview ? (
            <View style={styles.footer}>
              {preview.confirmationAvailable ? (
                action === 'end' ? (
                  <Button
                    title="没有要入账的行 · 结束本次导入"
                    onPress={flow.cancel}
                    disabled={editingDisabled}
                    dimWhenDisabled={!pageLoading}
                  />
                ) : (
                  <Button
                    title={
                      action === 'blocked'
                        ? `确认入账 · 还有 ${pendingTotal} 行未决定`
                        : '确认入账'
                    }
                    onPress={() =>
                      confirmation.prepare(preview, () =>
                        flow.refresh({
                          batchId: preview.id,
                          version: preview.version,
                        }),
                      )
                    }
                    disabled={editingDisabled || action === 'blocked'}
                    dimWhenDisabled={!pageLoading || action === 'blocked'}
                  />
                )
              ) : (
                <Feedback text="当前环境暂未开放确认入账" />
              )}
              <View style={styles.previewActions}>
                <Button
                  title="取消"
                  onPress={flow.cancel}
                  secondary
                  grow
                  disabled={editingDisabled}
                  dimWhenDisabled={!pageLoading}
                />
                <Button
                  title="重新选择文件"
                  onPress={flow.choose}
                  grow
                  disabled={editingDisabled}
                  dimWhenDisabled={!pageLoading}
                />
              </View>
            </View>
          ) : !showingConfirmation && loading ? (
            <Button title="取消" onPress={flow.cancel} secondary />
          ) : null}
        </TabPageContent>
        <TabBar
          active="import"
          followHomeAppearance
          onAi={() => navigation.navigate('AiChat')}
          onHome={goHome}
          onLedger={() => navigation.navigate('Ledger')}
          onAdd={recorder.show}
        />
        {rowSheet && activeRow && !showingConfirmation ? (
          <Sheet
            visible
            title={rowSheet.mode === 'edit' ? `处理第 ${activeRow.source.row} 行` : `第 ${activeRow.source.row} 行详情`}
            contentKey={rowSheet.mode}
            onClose={() => setRowSheet(undefined)}
            returnFocus={rowSheet.returnFocus}
          >
            {rowSheet.mode === 'edit' && activeRow.review ? (
              <ImportRowEditor
                review={activeRow.review}
                allowAlias={preview?.summary?.stagingVersion === 3}
                categories={state.categories}
                disabled={editingDisabled}
                onLoadCategories={flow.loadCategories}
                onSave={choice => flow.saveRow(activeRow, choice)}
                onClose={() => setRowSheet({ ...rowSheet, mode: 'details' })}
              />
            ) : (
              <>
                <ImportRowDetails row={activeRow} styles={styles} />
                <ImportRowActions
                  row={activeRow}
                  styles={styles}
                  disabled={editingDisabled}
                  onEdit={() => setRowSheet({ ...rowSheet, mode: 'edit' })}
                  onSave={choice => flow.saveRow(activeRow, choice)}
                />
              </>
            )}
            {feedbackInSheet && state.message ? <Feedback text={state.message} error={!busy} /> : null}
            {feedbackInSheet && state.retry ? (
              <Button title={retryTitle} onPress={flow.retry} secondary disabled={busy} />
            ) : null}
          </Sheet>
        ) : null}
      </SafeAreaView>
      <AddEntryModal recorder={recorder} />
    </LinearGradient>
  );
}

const createStyles = (palette: SettingsPalette, dark: boolean) => StyleSheet.create({
  workspace: {
    flex: 1,
    gap: spacing.sm,
    paddingTop: spacing.md,
    // 为底部导航凸出的记账按钮留出空间。
    paddingBottom: spacing.xl + spacing.xs,
  },
  viewport: { flex: 1, minHeight: 0 },
  billPanel: { flex: 1, minHeight: 0, padding: 0, gap: 0 },
  billContent: { padding: spacing.md, gap: spacing.md },
  filePickerContent: { flexGrow: 1, justifyContent: 'center' },
  filePicker: { alignSelf: 'center', width: '100%', maxWidth: 224, gap: spacing.sm },
  filePickerArt: { width: '100%', height: 176 },
  filePickerHint: { textAlign: 'center' },
  footer: { gap: spacing.sm },
  stepTrack: {
    flexDirection: 'row',
    marginHorizontal: spacing.xs,
    paddingTop: spacing.xs,
  },
  step: { flex: 1, gap: spacing.xs + 2 },
  stepMarker: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  railSegment: {
    flex: 1,
    height: 2,
    backgroundColor: palette.border,
  },
  activeRail: { backgroundColor: palette.primary },
  hiddenRail: { opacity: 0 },
  stepNode: {
    minWidth: 24,
    minHeight: 24,
    padding: 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: spacing.xs,
    borderWidth: 1.5,
    borderColor: palette.borderHigh,
    transform: [{ rotate: '45deg' }],
  },
  activeNode: { borderColor: dark ? palette.primaryLow : palette.primaryHigh },
  stepNumber: {
    color: dark ? darkHomeColors.navInactive : palette.muted,
    fontSize: typography.small,
    fontWeight: '700',
    transform: [{ rotate: '-45deg' }],
  },
  activeNumber: { color: palette.onPrimary },
  stepLabel: {
    color: palette.textSecondary,
    fontSize: typography.small,
    textAlign: 'center',
  },
  bulkFooter: { paddingHorizontal: spacing.md, paddingTop: spacing.xs, paddingBottom: spacing.sm, gap: spacing.xs },
  bulkHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  selectionStatus: { flex: 1, color: palette.textSecondary, fontSize: typography.label },
  checkboxTarget: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  previewActions: { flexDirection: 'row', gap: spacing.sm },
  summary: {
    backgroundColor: dark ? darkHomeColors.budgetPanel : palette.primaryTint,
    borderRadius: radius.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: spacing.md,
    rowGap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  summaryPending: { color: palette.dangerText, fontSize: typography.caption },
  pageSummary: {
    color: palette.textSecondary,
    fontSize: typography.caption,
    textAlign: 'center',
  },
  heading: {
    color: palette.text,
    fontSize: typography.heading,
    fontWeight: '800',
  },
  detail: { color: palette.textSecondary, fontSize: typography.caption },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowDivider: { borderTopWidth: 1, borderTopColor: palette.border },
  rowButton: { flex: 1, minHeight: 44, justifyContent: 'center', gap: 2, paddingVertical: spacing.xs },
  rowName: { flex: 1, color: palette.text, fontSize: typography.caption, fontWeight: '600' },
  rowAmount: { maxWidth: '45%', color: palette.text, fontSize: typography.caption, fontVariant: ['tabular-nums'], fontWeight: '600' },
  rowPreviewMeta: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  rowDate: { color: palette.muted, fontSize: typography.small },
  rowProblem: { flexShrink: 1, color: palette.warning, fontSize: typography.small },
  rowDetails: { gap: spacing.sm },
  rowHeading: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  detailHeading: { flexWrap: 'wrap' },
  rowMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
  },
  merchant: {
    color: palette.text,
    fontSize: typography.body,
    fontWeight: '700',
    flexShrink: 1,
  },
  amount: {
    color: palette.text,
    fontSize: typography.body,
    fontVariant: ['tabular-nums'],
    fontWeight: '700',
  },
  reason: { color: palette.warning, fontSize: typography.caption },
});
