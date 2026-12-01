import { Image, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import xiaoheImportSuccess from '../../assets/xiaohe-import-success.png';
import { Button, Feedback, Panel, ui } from '../../components/AccountUI';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { spacing } from '../../theme/tokens';
import type { LedgerDateRange } from '../ledger/ledgerFormat';
import type { ConfirmationRequest } from './importApi';
import type { ConfirmationReview } from './importConfirmation';
import type { useImportConfirmation } from './useImportConfirmation';
import { ImportRewardFeedback } from './ImportRewardFeedback';

const resultMascotSize = 112;
const resultSummaryHeight = 200;

type Props = {
  confirmation: ReturnType<typeof useImportConfirmation>;
  onReturn: (request: ConfirmationRequest, refresh: boolean) => void;
  onLedger: (dateRange?: LedgerDateRange) => void;
  onHome: () => void;
};

function ReviewTotals({ review }: { review: ConfirmationReview }) {
  const { palette } = useSettingsAppearance();
  const caption = [ui.caption, { color: palette.textSecondary }];
  return (
    <>
      <Text style={caption}>
        收入 ¥{review.income} · 支出 ¥{review.expense}
      </Text>
      <Text style={caption}>
        跳过重复 {review.duplicateSkips} 行 · 不计入特殊 {review.specialSkips}{' '}
        行
      </Text>
      {review.otherSkips ? (
        <Text style={caption}>其他跳过 {review.otherSkips} 行</Text>
      ) : null}
    </>
  );
}

export function ImportConfirmationPanel({
  confirmation,
  onReturn,
  onLedger,
  onHome,
}: Props) {
  const { palette } = useSettingsAppearance();
  const { fontScale } = useWindowDimensions();
  const heading = [ui.heading, { color: palette.text }];
  const caption = [ui.caption, { color: palette.textSecondary }];
  const { state, busy, finish, retry, submit } = confirmation;
  switch (state.stage) {
    case 'idle':
      return null;
    case 'loading':
    case 'preparing':
      return (
        <Panel>
          <Feedback
            text={
              state.stage === 'loading'
                ? '正在读取本机确认记录…'
                : '正在核对整批入账选择…'
            }
          />
        </Panel>
      );
    case 'storageError':
      return (
        <Panel>
          <Feedback text="无法安全读取或保存确认记录，请重试" error />
          <Button title="重试读取确认记录" onPress={retry} disabled={busy} />
        </Panel>
      );
    case 'ready':
      return (
        <Panel>
          <Text accessibilityRole="header" style={heading}>
            确认入账
          </Text>
          <Text style={caption}>
            本次将入账 {state.review.entries.length} 行
          </Text>
          <ReviewTotals review={state.review} />
          <Button title="确认入账" onPress={submit} busy={busy} />
          <Button
            title="返回核对"
            onPress={() => finish()}
            disabled={busy}
            secondary
          />
        </Panel>
      );
    case 'result':
      return (
        <View style={styles.result}>
          <Panel solid>
            <ScrollView
              nestedScrollEnabled
              style={[styles.resultSummary, { height: resultSummaryHeight * Math.max(1, fontScale) }]}
              contentContainerStyle={styles.resultSummaryContent}
            >
              <View style={styles.resultHeader}>
                <View style={styles.resultHeaderText}>
                  <Text accessibilityRole="header" style={heading}>
                    导入完成
                  </Text>
                  <Text style={caption}>
                    已入账 {state.receipt.entries.length} 行
                  </Text>
                </View>
                <Image source={xiaoheImportSuccess} resizeMode="contain" accessible={false}
                  accessibilityIgnoresInvertColors importantForAccessibility="no" style={styles.resultMascot} />
              </View>
              {state.review ? <ReviewTotals review={state.review} /> : null}
            </ScrollView>
            <Button
              title="查看账单"
              onPress={() =>
                finish((_, __, dateRange) => {
                  onReturn(state.request, false);
                  onLedger(dateRange);
                }, 'ledger')
              }
              disabled={busy}
            />
            <Button
              title="再导入一份"
              onPress={() => finish(onReturn)}
              disabled={busy}
              secondary
            />
            <Button
              title="回首页"
              onPress={() =>
                finish(() => {
                  onReturn(state.request, false);
                  onHome();
                })
              }
              disabled={busy}
              secondary
            />
          </Panel>
          {state.message ? <Feedback text={state.message} error /> : null}
          <ImportRewardFeedback batchId={state.request.batchId} />
        </View>
      );
    case 'pending':
      return (
        <Panel>
          <Feedback
            text={busy ? '正在核对原确认请求…' : state.message}
            error={!busy}
          />
          <Button title="核对原入账结果" onPress={retry} busy={busy} />
        </Panel>
      );
    case 'unavailable':
      return (
        <Panel>
          <Feedback text={state.message} error />
          <ImportRewardFeedback batchId={state.request.batchId} />
          <Button title="查看现有账单" onPress={() => onLedger()} disabled={busy} />
          <Button
            title="已核对账单"
            onPress={() => finish(onReturn)}
            disabled={busy}
            secondary
          />
        </Panel>
      );
    case 'recheck':
      return (
        <Panel>
          <Feedback text={state.message} error />
          <Button
            title={state.refresh ? '重新读取预览' : '返回上传'}
            onPress={() => finish(onReturn)}
            disabled={busy}
          />
        </Panel>
      );
  }
}

const styles = StyleSheet.create({
  result: { gap: spacing.sm, paddingBottom: spacing.sm },
  resultSummary: { flexGrow: 0 },
  resultSummaryContent: { gap: spacing.md },
  resultHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  resultHeaderText: { flex: 1, minWidth: 0, gap: spacing.sm },
  resultMascot: { width: resultMascotSize, height: resultMascotSize },
});
