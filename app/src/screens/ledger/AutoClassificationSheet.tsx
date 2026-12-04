import { useState, useRef, type ComponentRef, type RefObject } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Button, Feedback } from '../../components/AccountUI';
import { Icon } from '../../components/Icon';
import { Sheet } from '../../components/Sheet';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { font, radius, spacing, typography } from '../../theme/tokens';
import { classificationMessage, defaultClassificationRange, validClassificationRange } from './classificationApi';
import { DatePickerSheet } from './LedgerSheets';
import { localDate } from './ledgerFormat';
import type { useClassification } from './useClassification';

type DateField = 'startOn' | 'endOn';

export function AutoClassificationSheet({ classification, onClose, returnFocus }: {
  classification: ReturnType<typeof useClassification>;
  onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { palette } = useSettingsAppearance();
  const { width, fontScale } = useWindowDimensions();
  const stackDates = width / fontScale < 285;
  const [dates, setDates] = useState(defaultClassificationRange);
  const [dateField, setDateField] = useState<DateField | null>(null);
  const startRef = useRef<ComponentRef<typeof Pressable>>(null);
  const endRef = useRef<ComponentRef<typeof Pressable>>(null);
  const { active, busy, error, job, pending, ready } = classification;
  const today = localDate();
  const progressText = job ? `已处理 ${job.processedCount} / ${job.totalCount} 笔` : '';
  const range = job ?? pending;
  const editing = ready && !job && !pending;
  const dayButton = (field: DateField, label: string, ref: typeof startRef) => (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={`${label} ${dates[field]}`}
      accessibilityHint="打开日期选择器"
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={() => setDateField(field)}
      style={[styles.date, stackDates && styles.dateStack, { backgroundColor: palette.surface, borderColor: palette.border }]}
    >
      <View style={styles.dateText}>
        <Text style={[styles.caption, { color: palette.textSecondary }]}>{label}</Text>
        <Text style={[styles.body, { color: palette.text }]}>{dates[field]}</Text>
      </View>
      <Icon name="down" size={18} color={palette.textSecondary} />
    </Pressable>
  );

  return (
    <>
      <Sheet visible title="自动分类" onClose={onClose} returnFocus={returnFocus}>
        {range ? <Text style={[styles.caption, { color: palette.textSecondary }]}>
          {range.startOn} 至 {range.endOn}
        </Text> : null}
        {job ? (
          <>
            <Text accessibilityLiveRegion="polite" style={[styles.body, { color: palette.text }]}>
              {classificationMessage(job)}
            </Text>
            {active ? (
              <>
                <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: palette.textSecondary }]}>
                  {progressText}
                </Text>
                <View accessible accessibilityRole="progressbar" accessibilityLabel="自动分类进度" accessibilityHint="读取服务端已确认的处理进度"
                  accessibilityValue={{ min: 0, max: Math.max(job.totalCount, 1), now: job.processedCount }}
                  style={[styles.track, { backgroundColor: palette.surfaceHigh }]}>
                  <View style={[styles.fill, {
                    backgroundColor: palette.primary, width: `${100 * job.processedCount / Math.max(job.totalCount, 1)}%`,
                  }]} />
                </View>
              </>
            ) : (
              <Text accessibilityLiveRegion="polite" style={[styles.body, styles.result, { color: palette.text }]}>
                已成功分类 {job.succeededCount} 笔，共消耗 {job.chargedPoints} 积分
              </Text>
            )}
          </>
        ) : null}
        {pending && !job ? <Text accessibilityLiveRegion="polite" style={[styles.body, { color: palette.text }]}>
          {busy ? '正在核对原分类请求…' : '本次分类尚待确认'}
        </Text> : null}
        {!ready && !error && !pending && !job ? <Feedback text="正在查询最近的自动分类…" /> : null}
        {editing ? (
          <>
            <View style={[styles.dates, stackDates && styles.datesStack]}>
              {dayButton('startOn', '起始日期', startRef)}
              {dayButton('endOn', '结束日期', endRef)}
            </View>
            <Text style={[styles.body, { color: palette.text }]}>
              处理所选日期内本人已入账且未分类的账目。模型接收脱敏后的交易对方、备注、收支方向、临时序号及分类候选。
            </Text>
            <Text style={[styles.caption, { color: palette.textSecondary }]}>
              有待分类账单时，开始需预留 50 积分。按实际用量扣费，未用部分会释放。
            </Text>
            <Button title="开始自动分类" disabled={busy || dates.endOn > today || !validClassificationRange(dates)}
              onPress={() => { classification.start(dates).catch(() => undefined); }} />
          </>
        ) : null}
        {error ? <Feedback text={error} error /> : null}
        {error && (!editing || pending || job) ? <Button title="重新查询" secondary disabled={busy}
          onPress={() => { classification.refresh().catch(() => undefined); }} /> : null}
        {pending && !job && !busy ? <Button title="重试原请求"
          onPress={() => { classification.retry().catch(() => undefined); }} /> : null}
        {job && !active && !pending ? <Button title="开始新的分类" disabled={busy}
          onPress={() => { setDates(defaultClassificationRange()); classification.prepare(); }} /> : null}
        <Button title="关闭" secondary onPress={onClose} />
      </Sheet>
      {dateField ? <DatePickerSheet
        visible
        title={dateField === 'startOn' ? '选择起始日期' : '选择结束日期'}
        value={dates[dateField]}
        min={dateField === 'endOn' ? dates.startOn : undefined}
        max={dateField === 'startOn' && dates.endOn < today ? dates.endOn : today}
        onPick={date => { if (date) setDates(previous => ({ ...previous, [dateField]: date })); }}
        onClose={() => setDateField(null)}
        returnFocus={dateField === 'startOn' ? startRef : endRef}
      /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  dates: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  date: {
    minHeight: 48, flexGrow: 1, flexBasis: '45%', flexDirection: 'row',
    alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm,
    borderRadius: radius.md, borderWidth: 1, padding: spacing.sm,
  },
  datesStack: { flexDirection: 'column', flexWrap: 'nowrap' },
  dateStack: { flexBasis: 'auto', flexGrow: 0 },
  dateText: { flexShrink: 1, gap: spacing.xs },
  caption: { fontFamily: font, fontSize: typography.caption },
  body: { fontFamily: font, fontSize: typography.body },
  result: { fontWeight: '700' },
  track: { height: 8, overflow: 'hidden', borderRadius: radius.round },
  fill: { height: '100%', borderRadius: radius.round },
});
