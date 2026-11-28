import {
  type ComponentRef,
  Fragment,
  useEffect,
  useRef,
  useState,
} from 'react';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '../../auth/context';
import { Button, Feedback, Panel, ui } from '../../components/AccountUI';
import { Chip, Segmented, TabBar } from '../../components/HomeParts';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { colors, radius, spacing, typography } from '../../theme/tokens';
import type { ImportRow, PreviewFilter } from './importApi';
import { readConfirmedCount } from './importApi';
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

function ImportSteps({ active }: { active: number }) {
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
              <Fragment key={label}>
                {index > 0 ? (
                  <View
                    style={[styles.railSegment, complete && styles.activeRail]}
                  />
                ) : null}
                <LinearGradient
                  colors={
                    complete
                      ? [colors.primaryHigh, colors.primary]
                      : [colors.backgroundDeep, colors.backgroundDeep]
                  }
                  style={[styles.stepNode, complete && styles.activeNode]}
                >
                  <Text
                    style={[styles.stepNumber, complete && styles.activeNumber]}
                  >
                    {index + 1}
                  </Text>
                </LinearGradient>
              </Fragment>
            );
          })}
        </View>
        <View style={styles.stepLabels}>
          {steps.map(label => (
            <Text key={label} style={styles.stepLabel}>
              {label}
            </Text>
          ))}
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

function PreviewRow({
  row,
  selected,
  onToggle,
}: {
  row: ImportRow;
  selected?: boolean;
  onToggle?: () => void;
}) {
  const { review } = row;
  const duplicate = review?.duplicate;
  const needsReview = row.kind !== 'ready';
  const originalStatus = row.normalized?.status ?? row.sourceFields?.status;
  const reasons = new Set(
    row.problems.map(problem => problems[problem.code] ?? '记录需核对'),
  );
  if (duplicate) {
    reasons.add(
      duplicate.reason === 'in_file'
        ? '同一文件内已有相同交易单号'
        : '账本中已有相同交易单号',
    );
  }
  return (
    <View
      style={[
        styles.row,
        duplicate ? styles.duplicateRow : needsReview && styles.reviewRow,
      ]}
    >
      <View style={styles.rowHeading}>
        {onToggle || selected !== undefined ? (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={`勾选第 ${row.source.row} 行`}
            accessibilityHint="点按勾选或取消这一行，用于批量跳过"
            onPress={onToggle}
            disabled={!onToggle}
            style={[styles.checkbox, selected ? styles.checkboxOn : null]}
          >
            {selected ? <Text style={styles.checkMark}>✓</Text> : null}
          </Pressable>
        ) : null}
        <Text style={styles.merchant}>
          {review
            ? review.effective.merchant ?? '未填写交易对象'
            : row.normalized?.merchant ??
              row.sourceFields?.merchant ??
              '交易对象未识别'}
        </Text>
        <Text style={styles.amount}>{amountText(row)}</Text>
      </View>
      <View style={styles.rowMeta}>
        <Text style={styles.detail}>
          {review?.effective.occurredOn ??
            row.normalized?.occurredOn ??
            row.sourceTime?.slice(0, 10) ??
            '日期未识别'}{' '}
          · {row.review?.effective.categoryId ? '已分类' : '未分类'}
        </Text>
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
      <Text style={styles.detail}>
        {row.source.sheet} · Excel 第 {row.source.row} 行
      </Text>
      {review?.merchantAlias ? (
        <Text style={styles.detail}>
          已匹配个人别名 · {review.merchantAlias.merchant}
        </Text>
      ) : null}
      {review?.blockers.includes('CATEGORY_UNAVAILABLE') ? (
        <Text style={styles.reason}>分类已不可用，请重新选择</Text>
      ) : null}
      {originalStatus ? (
        <Text style={styles.detail}>原始状态：{originalStatus}</Text>
      ) : null}
      {[...reasons].map(reason => (
        <Text key={reason} style={styles.reason}>
          {reason}
        </Text>
      ))}
    </View>
  );
}

function ReviewSummary({
  review,
  busy,
  onApplyDefaults,
}: {
  review: ReviewCounts;
  busy: boolean;
  onApplyDefaults: () => void;
}) {
  const progress = reviewProgress(review);
  const pending = [
    { label: '疑似重复', count: review.pendingDuplicate },
    { label: '需补确认', count: review.pendingConfirmation },
    { label: '无法解析', count: review.pendingInvalid },
  ].filter(part => part.count > 0);
  const breakdown = [
    progress.auto > 0 ? `系统自动确认 ${progress.auto} 行` : '',
    progress.manual > 0 ? `你确认 ${progress.manual} 行` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  // Only anomalies and edited rows need the user; the untouched clean rows are one tap away.
  const needsUser = progress.pendingAnomaly + progress.pendingEdited;
  return (
    <View style={styles.summary}>
      <Text style={styles.summaryTitle}>{progress.expected} 行将入账</Text>
      {breakdown ? <Text style={styles.detail}>{breakdown}</Text> : null}
      {needsUser > 0 ? (
        <Text style={styles.summaryPending} accessibilityLiveRegion="polite">
          {needsUser} 行待你处理
          {pending.length
            ? ` · ${pending
                .map(part => `${part.label} ${part.count}`)
                .join(' · ')}`
            : ''}
          {progress.pendingEdited > 0
            ? ` · 你改过但没选入账 ${progress.pendingEdited}`
            : ''}
        </Text>
      ) : null}
      {progress.skipped > 0 ? (
        <Text style={styles.detail}>已跳过 {progress.skipped} 行</Text>
      ) : null}
      {progress.pendingAuto > 0 ? (
        <>
          <Text style={styles.detail}>
            其余 {progress.pendingAuto} 行没有异常，可一次按默认规则确认
          </Text>
          <Button
            title={`自动确认这 ${progress.pendingAuto} 行`}
            onPress={onApplyDefaults}
            disabled={busy}
            secondary
          />
        </>
      ) : null}
      {progress.pendingEdited > 0 ? (
        <Text style={styles.detail}>
          你改过的行不会被自动确认，请到「全部」里逐行选定
        </Text>
      ) : null}
    </View>
  );
}

export function ImportScreen({ navigation }: Props) {
  const { manager, state: session } = useSession();
  const flow = useImportPreview(manager, session.userId);
  const confirmation = useImportConfirmation(manager, session.userId ?? '');
  const showingConfirmation = confirmation.state.stage !== 'idle';
  const { state, busy, filter } = flow;
  const [confirmedCount, setConfirmedCount] = useState<number | null>();
  const justConfirmed = confirmation.state.stage === 'result';
  useEffect(() => {
    const request = new AbortController();
    async function loadCount() {
      try {
        const scope = manager.scope();
        const result = await readConfirmedCount(scope.client, request.signal);
        if (scope.current() && !request.signal.aborted) {
          setConfirmedCount(
            Number.isSafeInteger(result?.count) && result.count >= 0
              ? result.count
              : null,
          );
        }
      } catch {
        if (!request.signal.aborted) setConfirmedCount(null);
      }
    }
    loadCount();
    return () => request.abort();
  }, [manager, session.userId, justConfirmed]);
  const [editor, setEditor] = useState<{ row: ImportRow; version: number }>();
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
    setEditor(undefined);
  }, [preview]);
  const loading = state.stage === 'upload' || state.stage === 'parse';
  const editingDisabled =
    busy ||
    flow.aliasStorage !== 'ready' ||
    state.retry === 'row' ||
    state.retry === 'read';
  const review = preview?.summary?.review;
  // #94: confirmation needs an explicit decision on every row, so anything undecided blocks it.
  const progress = review ? reviewProgress(review) : undefined;
  const pendingTotal = progress?.remaining ?? 0;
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
  const decide = (decision: 'include' | 'skip') => {
    setBulkNotice(undefined);
    void flow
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
      colors={[colors.surface, colors.background, colors.backgroundDeep]}
      style={ui.flex}
    >
      <SafeAreaView edges={['top', 'left', 'right']} style={ui.flex}>
        <ScrollView
          ref={scroll}
          contentContainerStyle={ui.page}
          keyboardShouldPersistTaps="handled"
        >
          <Text accessibilityRole="header" style={ui.title}>
            导入账单
          </Text>
          <ImportSteps
            active={
              confirmation.state.stage === 'result'
                ? 2
                : preview || showingConfirmation
                ? 1
                : 0
            }
          />
          {showingConfirmation ? (
            <ImportConfirmationPanel
              confirmation={confirmation}
              onReturn={(request, refresh) => {
                if (refresh) flow.refresh(request);
                else flow.reset();
              }}
              onLedger={() => navigation.navigate('Ledger')}
              onHome={() => navigation.popTo('Home')}
            />
          ) : (
            <>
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
              <Panel>
                <Text
                  accessibilityRole="header"
                  accessibilityLiveRegion="polite"
                  style={styles.heading}
                >
                  {state.stage === 'upload'
                    ? '正在上传并解析账单…'
                    : state.stage === 'parse'
                    ? '正在读取账单预览…'
                    : '微信账单'}
                </Text>
                {state.name ? (
                  <Text style={styles.detail}>{state.name}</Text>
                ) : null}
                {preview ? (
                  <>
                    <Segmented<PreviewFilter>
                      label="预览筛选"
                      options={[
                        {
                          value: 'review',
                          label: `待核对 (${preview.pagination.reviewRows})`,
                        },
                        { value: 'auto', label: `自动 (${autoCount})` },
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
                    {review ? (
                      <ReviewSummary
                        review={review}
                        busy={busy}
                        onApplyDefaults={flow.applyDefaults}
                      />
                    ) : null}
                    {review && preview.rows.length ? (
                      <View style={styles.bulk}>
                        <Text
                          style={styles.detail}
                          accessibilityLiveRegion="polite"
                        >
                          {pickedCount > 0
                            ? `已勾选 ${pickedCount} 行${
                                pickAll && excluded.size > 0
                                  ? `（全选 ${tabTotal} 行，已取消 ${excluded.size} 行）`
                                  : ''
                              }`
                            : `逐行勾选，或全选本页签 ${tabTotal} 行`}
                        </Text>
                        <View style={styles.bulkActions}>
                          <Button
                            title={pickAll ? '不全选' : `全选 (${tabTotal})`}
                            onPress={() => {
                              setPickAll(!pickAll);
                              setPicked(new Set());
                              setExcluded(new Set());
                            }}
                            disabled={editingDisabled || tabTotal === 0}
                            secondary
                          />
                          {pickedCount > 0 ? (
                            <>
                              <Button
                                title={`确认这 ${pickedCount} 行`}
                                onPress={() => decide('include')}
                                disabled={editingDisabled}
                              />
                              <Button
                                title={`跳过这 ${pickedCount} 行`}
                                onPress={() => decide('skip')}
                                disabled={editingDisabled}
                                secondary
                              />
                            </>
                          ) : null}
                        </View>
                        {bulkNotice ? <Feedback text={bulkNotice} /> : null}
                      </View>
                    ) : null}
                    {state.aliasNotice ? (
                      <Feedback text={state.aliasNotice} />
                    ) : null}
                    {preview.rows.length ? (
                      <View>
                        {preview.rows.map(row => {
                          const selection = row.review;
                          const editing =
                            editor?.row === row &&
                            editor.version === preview.version;
                          return (
                            <View key={row.ordinal}>
                              <PreviewRow
                                row={row}
                                selected={
                                  pickAll
                                    ? !excluded.has(row.ordinal)
                                    : picked.has(row.ordinal)
                                }
                                onToggle={
                                  !selection
                                    ? undefined
                                    : () =>
                                        (pickAll ? setExcluded : setPicked)(
                                          previous => {
                                            const next = new Set(previous);
                                            if (next.has(row.ordinal)) {
                                              next.delete(row.ordinal);
                                            } else {
                                              next.add(row.ordinal);
                                            }
                                            return next;
                                          },
                                        )
                                }
                              />
                              {selection ? (
                                <View style={styles.rowActions}>
                                  {!editing &&
                                  (selection.eligible ||
                                    (selection.duplicate &&
                                      selection.blockers.length === 1 &&
                                      selection.blockers[0] ===
                                        'DUPLICATE_NOT_OVERRIDDEN')) &&
                                  (!selection.explicit ||
                                    selection.decision === 'skip') ? (
                                    <Button
                                      title={
                                        selection.duplicate
                                          ? `第 ${row.source.row} 行：保留并计入`
                                          : `第 ${row.source.row} 行选为入账`
                                      }
                                      onPress={() =>
                                        flow.saveRow(row, {
                                          decision: 'include',
                                          ...(selection.duplicate
                                            ? { duplicateOverride: true }
                                            : {}),
                                        })
                                      }
                                      disabled={editingDisabled}
                                      secondary
                                    />
                                  ) : null}
                                  {!selection.blockers.some(
                                    code =>
                                      code === 'SOURCE_ID_INVALID' ||
                                      code === 'UNCORRECTABLE_PROBLEM',
                                  ) && !editing ? (
                                    <Button
                                      title={`处理第 ${row.source.row} 行`}
                                      onPress={() =>
                                        setEditor({
                                          row,
                                          version: preview.version,
                                        })
                                      }
                                      disabled={editingDisabled}
                                      secondary
                                    />
                                  ) : null}
                                  {!selection.explicit ||
                                  selection.decision !== 'skip' ? (
                                    <Button
                                      title={`跳过第 ${row.source.row} 行`}
                                      onPress={() =>
                                        flow.saveRow(row, { decision: 'skip' })
                                      }
                                      disabled={editingDisabled}
                                      secondary
                                    />
                                  ) : null}
                                  {editing ? (
                                    <ImportRowEditor
                                      review={selection}
                                      allowAlias={
                                        preview.summary?.stagingVersion === 3
                                      }
                                      categories={state.categories}
                                      disabled={editingDisabled}
                                      onLoadCategories={flow.loadCategories}
                                      onSave={choice =>
                                        flow.saveRow(row, choice)
                                      }
                                      onClose={() => setEditor(undefined)}
                                    />
                                  ) : null}
                                  {state.rowErrorOrdinal === row.ordinal &&
                                  state.message ? (
                                    <Feedback text={state.message} error />
                                  ) : null}
                                  {state.rowErrorOrdinal === row.ordinal &&
                                  state.retry === 'row' ? (
                                    <Button
                                      title="重试保存此行"
                                      onPress={flow.retry}
                                      secondary
                                      disabled={busy}
                                    />
                                  ) : null}
                                </View>
                              ) : null}
                            </View>
                          );
                        })}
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
                {!preview && !loading ? (
                  <>
                    <Text
                      style={styles.detail}
                      accessibilityLiveRegion="polite"
                    >
                      {confirmedCount === undefined
                        ? '正在读取已导入份数…'
                        : confirmedCount === null
                        ? '暂时无法读取已导入份数'
                        : `已导入 ${confirmedCount} 份`}
                    </Text>
                    {[
                      '先预览核对，再确认入账',
                      '逐条处理疑似重复和特殊状态记录',
                      '可多次导入，已入账的交易会标为疑似重复',
                    ].map(line => (
                      <View key={line} style={styles.guidance}>
                        <View style={styles.bullet} />
                        <Text style={[styles.detail, styles.guidanceText]}>
                          {line}
                        </Text>
                      </View>
                    ))}
                    <Button
                      title="选择微信账单"
                      onPress={flow.choose}
                      busy={busy}
                      disabled={editingDisabled}
                    />
                  </>
                ) : null}
              </Panel>
              {state.message && state.rowErrorOrdinal === undefined ? (
                <Feedback text={state.message} error={!busy} />
              ) : null}
              {state.retry &&
              (state.retry !== 'row' || state.rowErrorOrdinal === undefined) ? (
                <Button
                  title={state.retry === 'row' ? '核对原别名保存结果' : '重试'}
                  onPress={flow.retry}
                  secondary
                  disabled={busy}
                />
              ) : null}
              {preview ? (
                <>
                  {preview.confirmationAvailable ? (
                    action === 'end' ? (
                      <Button
                        title="没有要入账的行 · 结束本次导入"
                        onPress={flow.cancel}
                        disabled={editingDisabled}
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
                    />
                    <Button
                      title="重新选择文件"
                      onPress={flow.choose}
                      grow
                      disabled={editingDisabled}
                    />
                  </View>
                </>
              ) : loading ? (
                <Button title="取消" onPress={flow.cancel} secondary />
              ) : null}
            </>
          )}
        </ScrollView>
        <TabBar
          active="import"
          onAi={() => navigation.navigate('AiChat')}
          onHome={navigation.goBack}
          onLedger={() => navigation.navigate('Ledger')}
          onAdd={() => navigation.navigate('Ledger')}
        />
      </SafeAreaView>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  stepTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  railSegment: {
    flex: 1,
    height: 3,
    marginHorizontal: spacing.sm,
    backgroundColor: colors.border,
  },
  activeRail: { backgroundColor: colors.primary },
  stepNode: {
    minWidth: 30,
    minHeight: 30,
    padding: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm - 2,
    borderWidth: 2,
    borderColor: colors.borderHigh,
    transform: [{ rotate: '45deg' }],
  },
  activeNode: { borderColor: colors.primaryLow },
  stepNumber: {
    color: colors.muted,
    fontSize: typography.label,
    fontWeight: '700',
    transform: [{ rotate: '-45deg' }],
  },
  activeNumber: { color: colors.onPrimary },
  stepLabels: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  stepLabel: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typography.small,
  },
  guidance: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  bullet: {
    width: 7,
    height: 7,
    backgroundColor: colors.primary,
    transform: [{ rotate: '45deg' }],
  },
  guidanceText: { flexShrink: 1 },
  bulk: {
    gap: spacing.xs,
    paddingVertical: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  bulkActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  checkbox: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.sm,
  },
  checkboxOn: { borderColor: colors.primary, backgroundColor: colors.primary },
  checkMark: { color: colors.onPrimary, fontSize: 16, lineHeight: 20 },
  previewActions: { flexDirection: 'row', gap: spacing.sm },
  summary: {
    backgroundColor: colors.backgroundDeep,
    borderRadius: radius.md,
    padding: spacing.sm,
    gap: spacing.xs,
  },
  summaryTitle: {
    color: colors.primary,
    fontSize: typography.caption,
    fontWeight: '700',
  },
  summaryPending: { color: colors.dangerText, fontSize: typography.caption },
  pageSummary: {
    color: colors.textSecondary,
    fontSize: typography.caption,
    textAlign: 'center',
  },
  heading: {
    color: colors.text,
    fontSize: typography.heading,
    fontWeight: '800',
  },
  detail: { color: colors.textSecondary, fontSize: typography.caption },
  row: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingVertical: 12,
    gap: spacing.xs,
  },
  duplicateRow: {
    marginHorizontal: -spacing.md,
    paddingLeft: spacing.md - spacing.xs,
    paddingRight: spacing.md,
    backgroundColor: colors.dangerPanel,
    borderLeftWidth: spacing.xs,
    borderLeftColor: colors.dangerFill,
  },
  reviewRow: {
    paddingLeft: spacing.sm,
    borderLeftWidth: 3,
    borderLeftColor: colors.primary,
  },
  rowHeading: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  rowMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
  },
  rowActions: { gap: spacing.xs, paddingBottom: spacing.sm },
  merchant: {
    color: colors.text,
    fontSize: typography.body,
    fontWeight: '700',
    flexShrink: 1,
  },
  amount: {
    color: colors.text,
    fontSize: typography.body,
    fontVariant: ['tabular-nums'],
    fontWeight: '700',
  },
  reason: { color: colors.warning, fontSize: typography.caption },
});
