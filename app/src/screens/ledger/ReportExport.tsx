import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { Button, Feedback } from '../../components/AccountUI';
import { Segmented } from '../../components/HomeParts';
import { Icon } from '../../components/Icon';
import { Sheet } from '../../components/Sheet';
import {
  reportDocuments, reportRequest, stageReport,
  type ReportFormat,
} from '../../reports/reportDocuments';
import { useSettingsAppearance, type SettingsPalette } from '../../theme/settingsAppearance';
import { font, radius, spacing, typography } from '../../theme/tokens';
import { localDate } from './ledgerFormat';
import { DatePickerSheet } from './LedgerSheets';

const formats = [{ value: 'xlsx', label: 'Excel .xlsx' }, { value: 'pdf', label: 'PDF .pdf' }] satisfies
  { value: ReportFormat; label: string }[];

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
    case 'REPORT_LIMIT_EXCEEDED': return '时间段太长，请缩短到三年以内再导出';
    case 'INVALID_FILE': return '报表文件无效或下载不完整，请重试';
    case 'SESSION_UNCONFIRMED': return '请先确认登录状态';
    case 'INVALID_REQUEST': return '所选时间段或文件格式暂不支持';
    case 'REPORT_CLEANUP': return '无法清理报表临时文件，请重试退出';
    case 'REPORT_UNAVAILABLE': return '当前设备暂时无法导出报表';
    default: return '无法下载报表，请重试';
  }
}

export function ReportExport() {
  const { appearance, palette: colors } = useSettingsAppearance();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { manager, state } = useSession();
  const trigger = useRef<React.ComponentRef<typeof Pressable>>(null);
  const active = useRef<Operation | null>(null);
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [format, setFormat] = useState<ReportFormat | ''>('');
  const [picking, setPicking] = useState<'from' | 'to' | null>(null);
  const [phase, setPhase] = useState<'form' | 'downloading' | 'ready' | 'saving' | 'sharing'>('form');
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const validRange = from !== '' && to !== '' && from <= to;
  const request = format && validRange ? reportRequest(from, to, format) : undefined;

  const release = useCallback(() => {
    const operation = active.current;
    active.current = null;
    operation?.detach?.();
    operation?.abort.abort();
    if (operation?.id) reportDocuments().drop(operation.id).catch(() => undefined);
  }, []);

  const close = useCallback(() => {
    release();
    setPicking(null);
    setOpen(false);
  }, [release]);

  useFocusEffect(useCallback(() => close, [close]));

  useEffect(() => {
    if (state.status !== 'authenticated') close();
  }, [close, state.status]);

  const show = () => {
    const today = localDate();
    const [year, month] = today.split('-').map(Number);
    // 默认本月：月初到今天，跟原来「月度」的直觉一致，用户可以直接改起止日。
    setFrom(`${year}-${String(month).padStart(2, '0')}-01`);
    setTo(today);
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

  const destinationBusy = phase === 'saving' || phase === 'sharing';

  return (
    <>
      <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel="导出报表"
        accessibilityHint="选择日期区间和文件格式" onPress={show}
        style={({ pressed }) => [styles.iconButton, appearance === 'light' && styles.lightIconButton, pressed && styles.iconPressed]}>
        <LinearGradient colors={[colors.surfaceHigh, colors.surface]} style={styles.iconContent}>
          <Icon name="download" size={24} color={colors.text} />
        </LinearGradient>
      </Pressable>
      {open ? (
        <Sheet visible title="导出统计报表" onClose={close} closable={!destinationBusy} returnFocus={trigger}>
          {phase === 'form' ? (
            <>
              <View style={styles.row}>
                <Pressable style={styles.field} accessibilityRole="button"
                  accessibilityLabel={`起始日期 ${from}`} accessibilityHint="打开起始日期选择"
                  onPress={() => setPicking('from')}>
                  <View style={styles.fieldLabel}>
                    <Text style={styles.caption}>起始日期</Text>
                    <Text style={styles.value}>{from}</Text>
                  </View>
                  <Icon name="down" size={18} color={colors.textSecondary} />
                </Pressable>
                <Pressable style={styles.field} accessibilityRole="button"
                  accessibilityLabel={`结束日期 ${to}`} accessibilityHint="打开结束日期选择"
                  onPress={() => setPicking('to')}>
                  <View style={styles.fieldLabel}>
                    <Text style={styles.caption}>结束日期</Text>
                    <Text style={styles.value}>{to}</Text>
                  </View>
                  <Icon name="down" size={18} color={colors.textSecondary} />
                </Pressable>
              </View>
              <Text style={styles.caption}>导出所选时间段内的全部收支和分类</Text>
              {from !== '' && to !== '' && from > to ? (
                <Feedback text="起始日期不能晚于结束日期" error />
              ) : null}
              <View style={styles.group}>
                <Text style={styles.caption}>文件格式</Text>
                <Segmented<ReportFormat | ''> colorScheme={appearance} label="文件格式" options={formats} value={format} onChange={setFormat} />
              </View>
              <Feedback text={feedback?.text} error={feedback?.error} />
              <View style={styles.row}>
                <Button title="取消" secondary grow onPress={close} />
                <Button title="下载报表" grow disabled={!format || !validRange} onPress={() => { download().catch(() => undefined); }} />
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
      {picking ? (
        <DatePickerSheet
          visible
          title={picking === 'from' ? '选择起始日期' : '选择结束日期'}
          value={picking === 'from' ? from : to}
          min={picking === 'to' ? from : undefined}
          max={picking === 'from' ? to : undefined}
          onPick={date => {
            if (date !== null) {
              if (picking === 'from') setFrom(date);
              else setTo(date);
            }
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      ) : null}
    </>
  );
}

const createStyles = (colors: SettingsPalette) => StyleSheet.create({
  iconButton: {
    width: 44, height: 44, borderRadius: radius.md, borderWidth: 2, borderBottomWidth: 3,
    borderColor: colors.borderHigh, backgroundColor: colors.surface, overflow: 'hidden',
  },
  lightIconButton: { borderColor: colors.primary },
  iconPressed: { transform: [{ translateY: 1 }] },
  iconContent: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  group: { gap: spacing.xs },
  row: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  field: {
    flex: 1, minHeight: 48, minWidth: 132, flexDirection: 'row', alignItems: 'center',
    gap: spacing.sm, padding: spacing.sm, backgroundColor: colors.backgroundDeep,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.md,
  },
  fieldLabel: { flex: 1, flexShrink: 1 },
  caption: { color: colors.textSecondary, fontFamily: font, fontSize: typography.small },
  value: { color: colors.text, fontFamily: font, fontSize: typography.form },
});
