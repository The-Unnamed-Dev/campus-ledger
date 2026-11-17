import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, findNodeHandle, Pressable, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { Button, Feedback } from '../../components/AccountUI';
import { Segmented } from '../../components/HomeParts';
import { Icon } from '../../components/Icon';
import { PickerOption } from '../../components/PickerOption';
import { Sheet } from '../../components/Sheet';
import {
  FIRST_REPORT_YEAR, LAST_REPORT_YEAR, reportDocuments, reportRequest, stageReport,
  type ReportFormat, type ReportPeriod,
} from '../../reports/reportDocuments';
import { colors, font, radius, spacing, typography } from '../../theme/tokens';
import { localDate } from './ledgerFormat';

const periods = [{ value: 'month', label: '月度' }, { value: 'year', label: '年度' }] satisfies
  { value: ReportPeriod; label: string }[];
const formats = [{ value: 'xlsx', label: 'Excel .xlsx' }, { value: 'pdf', label: 'PDF .pdf' }] satisfies
  { value: ReportFormat; label: string }[];
const months = Array.from({ length: 12 }, (_, index) => index + 1);

type Operation = {
  abort: AbortController;
  detach?: () => void;
  id?: string;
  busy?: boolean;
};

function reportError(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  if (error instanceof ApiError && error.status === 404) return '当前服务暂时无法导出报表';
  switch (code) {
    case 'TIMEOUT': return '下载超时，请重试';
    case 'NETWORK_ERROR': return '网络连接中断，请重试';
    case 'RATE_LIMITED': return '报表导出繁忙，请稍后重试';
    case 'REPORT_LIMIT_EXCEEDED': return '报表超过导出上限，请选择月度或其他周期';
    case 'INVALID_FILE': return '报表文件无效或下载不完整，请重试';
    case 'SESSION_UNCONFIRMED': return '请先确认登录状态';
    case 'INVALID_REQUEST': return '当前服务暂不支持所选报表格式或周期';
    case 'REPORT_CLEANUP': return '无法清理报表临时文件，请重试退出';
    case 'REPORT_UNAVAILABLE': return '当前设备暂时无法导出报表';
    default: return '无法下载报表，请重试';
  }
}

export function ReportExport() {
  const { manager, state } = useSession();
  const trigger = useRef<React.ComponentRef<typeof Pressable>>(null);
  const yearField = useRef<React.ComponentRef<typeof Pressable>>(null);
  const monthField = useRef<React.ComponentRef<typeof Pressable>>(null);
  const returnTo = useRef<'year' | 'month' | null>(null);
  const active = useRef<Operation | null>(null);
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState<ReportPeriod>('month');
  const [year, setYear] = useState(FIRST_REPORT_YEAR);
  const [month, setMonth] = useState(1);
  const [format, setFormat] = useState<ReportFormat | ''>('');
  const [picker, setPicker] = useState<'year' | 'month' | null>(null);
  const [decade, setDecade] = useState(FIRST_REPORT_YEAR);
  const [phase, setPhase] = useState<'form' | 'downloading' | 'ready' | 'saving' | 'sharing'>('form');
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const request = format ? reportRequest(period, year, month, format) : undefined;

  const release = useCallback(() => {
    const operation = active.current;
    active.current = null;
    operation?.detach?.();
    operation?.abort.abort();
    if (operation?.id) reportDocuments().drop(operation.id).catch(() => undefined);
  }, []);

  const close = useCallback(() => {
    release();
    returnTo.current = null;
    setPicker(null);
    setOpen(false);
  }, [release]);

  useFocusEffect(useCallback(() => close, [close]));

  useEffect(() => {
    if (state.status !== 'authenticated') close();
  }, [close, state.status]);

  useEffect(() => {
    if (picker || !open || !returnTo.current) return;
    const field = returnTo.current === 'year' ? yearField : monthField;
    returnTo.current = null;
    const frame = requestAnimationFrame(() => {
      const handle = findNodeHandle(field.current);
      if (handle) AccessibilityInfo.setAccessibilityFocus(handle);
    });
    return () => cancelAnimationFrame(frame);
  }, [open, picker]);

  const show = () => {
    const [thisYear, thisMonth] = localDate().split('-').map(Number);
    setYear(thisYear);
    setMonth(thisMonth);
    setPeriod('month');
    setFormat('');
    setFeedback(undefined);
    setPhase('form');
    setOpen(true);
  };

  const download = async () => {
    if (!request || active.current) return;
    const operation: Operation = { abort: new AbortController() };
    active.current = operation;
    setFeedback(undefined);
    setPhase('downloading');
    try {
      const scope = manager.reportScope();
      const user = state.userId;
      if (!user) throw new ApiError('SESSION_UNCONFIRMED', '请先确认登录状态');
      scope.signal.addEventListener('abort', close);
      operation.detach = () => scope.signal.removeEventListener('abort', close);
      const current = () => active.current === operation && scope.current();
      await manager.waitForReportCleanup();
      if (!current()) return;
      const owner = await reportDocuments().begin(JSON.stringify([manager.baseUrl, user]), Date.parse(scope.expiresAt));
      if (!current()) return;
      const id = await stageReport(scope.client, request, owner, operation.abort.signal);
      if (!current()) {
        await reportDocuments().drop(id);
        return;
      }
      operation.id = id;
      setPhase('ready');
    } catch (error) {
      if (active.current !== operation) return;
      release();
      setPhase('form');
      setFeedback({ text: reportError(error), error: true });
    }
  };

  const cancelDownload = () => {
    release();
    setPhase('form');
    setFeedback({ text: '已取消下载' });
  };

  const deliver = async (action: 'save' | 'share') => {
    const operation = active.current;
    if (!operation?.id || operation.busy) return;
    operation.busy = true;
    setPhase(action === 'save' ? 'saving' : 'sharing');
    try {
      const documents = reportDocuments();
      let message: string;
      if (action === 'save') {
        const saved = await documents.save(operation.id);
        message = saved ? '报表已保存到所选位置' : '已取消保存';
      } else {
        await documents.share(operation.id);
        message = '已打开系统分享面板';
      }
      if (active.current === operation) setFeedback({ text: message });
    } catch {
      if (active.current === operation) {
        setFeedback({ text: action === 'save' ? '无法保存报表，请重新下载后重试' : '无法分享报表，请重新下载后重试', error: true });
      }
    } finally {
      if (active.current === operation) {
        release();
        setPhase('form');
      }
    }
  };

  const exitPicker = () => {
    returnTo.current = picker;
    setPicker(null);
  };
  const choosingYear = picker === 'year';
  const destinationBusy = phase === 'saving' || phase === 'sharing';
  const optionValues = choosingYear ? Array.from({ length: 10 }, (_, index) => decade + index) : months;

  return (
    <>
      <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel="导出报表"
        accessibilityHint="选择报表周期和文件格式" onPress={show}
        style={({ pressed }) => [styles.iconButton, pressed && styles.iconPressed]}>
        <LinearGradient colors={[colors.surfaceHigh, colors.surface]} style={styles.iconContent}>
          <Icon name="download" size={24} />
        </LinearGradient>
      </Pressable>
      {open ? (
        <Sheet visible title={picker ? (choosingYear ? '选择年份' : '选择月份') : '导出统计报表'}
          onClose={picker ? exitPicker : close} closable={!destinationBusy} returnFocus={trigger}>
          {picker ? (
            <View style={styles.options}>
              {choosingYear ? (
                <View style={styles.yearNavigation}>
                  <Button title="上一组" secondary disabled={decade === FIRST_REPORT_YEAR}
                    onPress={() => setDecade(decade - 10)} />
                  <Text style={styles.caption}>{decade}–{decade + 9}年</Text>
                  <Button title="下一组" secondary disabled={decade + 9 === LAST_REPORT_YEAR}
                    onPress={() => setDecade(decade + 10)} />
                </View>
              ) : null}
              {optionValues.map(value => (
                <PickerOption key={value} label={`${value} ${choosingYear ? '年' : '月'}`}
                  selected={value === (choosingYear ? year : month)}
                  onPress={() => {
                    if (choosingYear) setYear(value);
                    else setMonth(value);
                    exitPicker();
                  }} />
              ))}
              <Button title="取消" secondary onPress={exitPicker} />
            </View>
          ) : phase === 'form' ? (
            <>
              <View style={styles.group}>
                <Text style={styles.caption}>报表周期</Text>
                <Segmented label="报表周期" options={periods} value={period} onChange={setPeriod} />
              </View>
              <View style={styles.row}>
                <Pressable ref={yearField} style={styles.field} accessibilityRole="button"
                  accessibilityLabel={`年份：${year}年`} accessibilityHint="打开年份选择"
                  onPress={() => { setDecade(year - year % 10); setPicker('year'); }}>
                  <View style={styles.fieldLabel}>
                    <Text style={styles.caption}>年份</Text><Text style={styles.value}>{year} 年</Text>
                  </View>
                  <Icon name="down" size={18} color={colors.textSecondary} />
                </Pressable>
                {period === 'month' ? (
                  <Pressable ref={monthField} style={styles.field} accessibilityRole="button"
                    accessibilityLabel={`月份：${month}月`} accessibilityHint="打开月份选择"
                    onPress={() => setPicker('month')}>
                    <View style={styles.fieldLabel}>
                      <Text style={styles.caption}>月份</Text><Text style={styles.value}>{month} 月</Text>
                    </View>
                    <Icon name="down" size={18} color={colors.textSecondary} />
                  </Pressable>
                ) : null}
              </View>
              <Text style={styles.caption}>包含所选周期内的全部收支和分类</Text>
              <View style={styles.group}>
                <Text style={styles.caption}>文件格式</Text>
                <Segmented<ReportFormat | ''> label="文件格式" options={formats} value={format} onChange={setFormat} />
              </View>
              <Feedback text={feedback?.text} error={feedback?.error} />
              <View style={styles.row}>
                <Button title="取消" secondary grow onPress={close} />
                <Button title="下载报表" grow disabled={!format} onPress={() => { void download(); }} />
              </View>
            </>
          ) : phase === 'downloading' ? (
            <>
              <Feedback text="正在下载报表…" />
              <Button title="取消下载" secondary onPress={cancelDownload} />
            </>
          ) : (
            <>
              <Feedback text={phase === 'saving' ? '正在保存报表…' : phase === 'sharing' ? '正在打开分享面板…' : '报表已下载'} />
              <Text style={styles.caption}>{request?.name}</Text>
              <View style={styles.row}>
                <Button title="分享" secondary grow disabled={destinationBusy} onPress={() => deliver('share')} />
                <Button title="保存到手机" grow disabled={destinationBusy} onPress={() => deliver('save')} />
              </View>
              <Button title="取消" secondary disabled={destinationBusy} onPress={close} />
            </>
          )}
        </Sheet>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  iconButton: {
    width: 44, height: 44, borderRadius: radius.md, borderWidth: 2, borderBottomWidth: 3,
    borderColor: colors.borderHigh, backgroundColor: colors.surface, overflow: 'hidden',
  },
  iconPressed: { transform: [{ translateY: 1 }] },
  iconContent: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  group: { gap: spacing.xs },
  options: { gap: 6 },
  row: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  field: {
    flex: 1, minHeight: 48, minWidth: 96, flexDirection: 'row', alignItems: 'center',
    gap: spacing.sm, padding: spacing.sm, backgroundColor: colors.backgroundDeep,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.md,
  },
  fieldLabel: { flex: 1, flexShrink: 1 },
  yearNavigation: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.sm },
  caption: { color: colors.textSecondary, fontFamily: font, fontSize: typography.small },
  value: { color: colors.text, fontFamily: font, fontSize: typography.form },
});
