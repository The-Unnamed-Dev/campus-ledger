import { ComponentRef, RefObject, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSession } from '../auth/context';
import { Button, Feedback } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, spacing, typography } from '../theme/tokens';
import { loadPoints, PointPage } from './engagement';

const names: Record<string, string> = { checkin: '每日签到', import: '导入微信账单', ai: '有效问答奖励', ai_cost: '小禾问答', streak: '连续记账奖励', campus_exchange: '青禾币兑换', campus_season: '校园赛季奖励' };

export function PointsSheet({ onClose, returnFocus, onEndOldCheckIn }: {
  onClose: () => void; returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
  onEndOldCheckIn?: () => Promise<void>;
}) {
  const { manager } = useSession();
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const textStyle = [styles.text, light && styles.lightText];
  const captionStyle = [styles.caption, light && styles.lightCaption];
  const [page, setPage] = useState<PointPage>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const mounted = useRef(true), loading = useRef(false);
  const load = async (cursor?: string) => {
    if (loading.current) return;
    loading.current = true; setBusy(true); setError('');
    let scope: ReturnType<typeof manager.scope> | undefined;
    try {
      scope = manager.scope();
      const result = await loadPoints(scope.client, scope.signal, cursor);
      if (scope.current() && mounted.current) {
        if (cursor && page && (result.snapshot.lastSequence !== page.snapshot.lastSequence || result.snapshot.balance !== page.snapshot.balance ||
          (result.items.length > 0 && page.items.length > 0 && BigInt(result.items[0].sequence) >= BigInt(page.items[page.items.length - 1].sequence)))) {
          setError('积分流水快照已变化，请关闭后重新查看');
        } else setPage(prior => cursor && prior ? { ...result, items: [...prior.items, ...result.items] } : result);
      }
    } catch {
      if (scope?.current() && mounted.current) setError('积分流水暂时无法读取，请重试');
    } finally {
      loading.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    mounted.current = true;
    load();
    return () => { mounted.current = false; };
    // The sheet owns one immutable pagination snapshot for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <Sheet visible title="积分流水" onClose={onClose} returnFocus={returnFocus} appearance="homeSettings">
    {page ? <Text style={textStyle}>本次快照余额 {page.snapshot.balance} 积分</Text> : null}
    {page?.items.length === 0 ? <Text style={textStyle}>还没有积分流水，完成签到可获得积分</Text> : null}
    {page?.items.map(item => <View key={item.id} style={styles.row}>
      <View style={styles.detail}><Text style={textStyle}>{item.taskPurpose === 'record' ? '记一笔账' : item.aiPurpose === 'classification' ? 'AI 自动分类' : names[item.reason]}</Text><Text style={captionStyle}>{item.businessDay}</Text></View>
      <Text style={textStyle}>{item.delta.startsWith('-') ? item.delta : `+${item.delta}`} 积分</Text>
      <Text style={captionStyle}>余额 {item.balanceAfter}</Text>
    </View>)}
    <Feedback text={busy ? '正在读取积分流水' : error} error={!!error} colorScheme={appearance} />
    {error ? <Button title="重试读取流水" secondary colorScheme={appearance} disabled={busy} onPress={() => { load(page?.nextCursor ?? undefined); }} /> : null}
    {page?.nextCursor && !error ? <Button title="加载更多流水" secondary colorScheme={appearance} disabled={busy} onPress={() => { load(page.nextCursor!); }} /> : null}
    {page && !page.nextCursor && !error && onEndOldCheckIn ? <Button title="已核对流水，保留旧签到记录并结束重试" secondary colorScheme={appearance} disabled={busy}
      onPress={async () => {
        if (loading.current) return;
        loading.current = true; setBusy(true);
        try { await onEndOldCheckIn(); onClose(); }
        catch { if (mounted.current) setError('旧签到记录尚未保存，请关闭后重新核对'); }
        finally { loading.current = false; if (mounted.current) setBusy(false); }
      }} /> : null}
  </Sheet>;
}
const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.md },
  detail: { flexGrow: 1 }, text: { color: colors.text, fontSize: typography.body }, caption: { color: colors.textSecondary, fontSize: typography.caption },
  lightText: { color: lightHomeColors.text },
  lightCaption: { color: lightHomeColors.textSecondary },
});
