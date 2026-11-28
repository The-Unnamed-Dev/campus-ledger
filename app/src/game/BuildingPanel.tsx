import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { MotionPressable } from '../motion/primitives';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import type { Building } from './campus';
import { FAMILY_ART } from './campusLayout';
import { MergeCheck, keeperOf, mergeCostFrom, refundOf, slotsOf, valueOf } from './gameRules';

const nameOf = (building: Building) => `${FAMILY_ART[building.family].name} Lv${building.level}`;

/** 合成按钮下方的一句说明：为什么不能合成，或者能和哪几栋合成。 */
export function mergeHint(check: MergeCheck, building: Building) {
  switch (check.kind) {
    case 'max': return '已是最高级 Lv5，不能再合成';
    case 'alone': return `再有一栋 ${nameOf(building)} 就能合成`;
    case 'short': return `合成要 ${check.cost} 青禾币，还差 ${check.need} 币`;
    case 'ok': return check.mates.length === 1 ? '高亮的那栋可以和它合成' : `高亮的 ${check.mates.length} 栋都可以和它合成`;
  }
}

/** 地图底部的楼信息卡：种类、等级、员工、产量、结算价值，合成与拆除入口。 */
export function BuildingCard({ building, check, picking, busy, onPick, onMerge, onDemolish, onCancelPick, onClose }: {
  building: Building;
  check: MergeCheck;
  picking: boolean;
  busy: boolean;
  onPick: (mate: Building) => void;
  onMerge: () => void;
  onDemolish: () => void;
  onCancelPick: () => void;
  onClose: () => void;
}) {
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const scheme = light ? 'light' : 'dark';
  if (picking && check.kind === 'ok') {
    // 地图上点发光的楼，或者直接点下面按地块列出的按钮（读屏也能用）。
    return (
      <View style={styles.card} testID="building-card">
        <Text style={styles.title} accessibilityLiveRegion="polite">选一栋高亮的 {nameOf(building)} 来合成</Text>
        <Text style={styles.hint}>点地图上发光的楼，或点下面的地块；点空地或“取消”放弃。</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.actions}>
          {check.mates.map(mate => (
            <Button key={mate.id} title={`第 ${mate.tile.y + 1} 行第 ${mate.tile.x + 1} 块`} colorScheme={scheme} onPress={() => onPick(mate)} />
          ))}
          <Button title="取消" colorScheme={scheme} secondary onPress={onCancelPick} />
        </ScrollView>
      </View>
    );
  }
  const cost = mergeCostFrom(building.level);
  const canMerge = check.kind === 'ok';
  return (
    <View style={styles.card} testID="building-card">
      <View style={styles.head}>
        <Text style={styles.title} accessibilityRole="header">{nameOf(building)}</Text>
        <MotionPressable onPress={onClose} accessibilityRole="button" accessibilityLabel="收起楼信息" accessibilityHint="回到小禾的提示" hitSlop={8} style={styles.close}>
          <Icon name="x" size={18} color={light ? lightHomeColors.muted : colors.muted} />
        </MotionPressable>
      </View>
      <View style={styles.stats}>
        <Stat label="员工" value={`${building.staff.length}/${slotsOf(building.level)}`} spoken={`员工 ${building.staff.length} 人，岗位 ${slotsOf(building.level)} 个`} />
        <Stat label="产量" value={`${building.hourlyRate} 币/时`} spoken={`产量每小时 ${building.hourlyRate} 青禾币`} />
        <Stat label="结算价值" value={`${valueOf(building.level)} 币`} spoken={`结算价值 ${valueOf(building.level)} 青禾币`} />
      </View>
      {building.staff.length === 0 ? <Text style={styles.note}>同学入住后可以派来上班产币</Text> : null}
      <View style={styles.actions}>
        <Button title={check.kind === 'max' ? '已满级' : `合成 · ${cost} 币`} colorScheme={scheme} grow
          disabled={!canMerge} busy={busy} onPress={onMerge} />
        <Button title={`拆除 · 返还 ${refundOf(building.level)} 币`} colorScheme={scheme} secondary grow busy={busy} onPress={onDemolish} />
      </View>
      <Text style={[styles.hint, check.kind === 'short' && styles.warn]} accessibilityLiveRegion="polite" testID="merge-hint">
        {mergeHint(check, building)}
      </Text>
    </View>
  );
}

function Stat({ label, value, spoken }: { label: string; value: string; spoken: string }) {
  const styles = useHomeAppearance().appearance === 'light' ? lightStyles : darkStyles;
  return (
    <View style={styles.stat} accessible accessibilityLabel={spoken} accessibilityHint="这栋楼的信息">
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={styles.statValue}>{value}</Text>
    </View>
  );
}

export type Confirm =
  | { kind: 'merge'; a: Building; b: Building }
  | { kind: 'demolish'; target: Building };

/** 合成、拆除的二次确认。结果未确认时留在这里，按原操作重试。 */
export function ConfirmSheet({ confirm, coins, busy, error, retry, onConfirm, onClose }: {
  confirm: Confirm | null;
  coins: number;
  busy: boolean;
  error: string;
  retry: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const scheme = light ? 'light' : 'dark';
  const shown = confirm;
  let title = '', lines: string[] = [], action = '';
  if (shown?.kind === 'merge') {
    const cost = mergeCostFrom(shown.a.level);
    const keep = keeperOf(shown.a, shown.b);
    title = '合成升级';
    lines = [
      `两栋 ${nameOf(shown.a)} 合成一栋 Lv${shown.a.level + 1}。`,
      `保留第 ${keep.tile.y + 1} 行第 ${keep.tile.x + 1} 块地上的那栋，另一栋的地块空出来，今天还能补盖。`,
      `花费 ${cost} 青禾币，余额 ${coins} → ${coins - cost}。`,
    ];
    action = '确认合成';
  } else if (shown?.kind === 'demolish') {
    const refund = refundOf(shown.target.level);
    title = '拆除这栋楼？';
    lines = [
      `拆除 ${nameOf(shown.target)}，返还 ${refund} 青禾币（结算价值 ${valueOf(shown.target.level)} 的一半）。`,
      '地块空出来，员工改为待业。拆除后不能恢复。',
    ];
    action = '拆除';
  }
  return (
    <Sheet visible={!!confirm} title={title} onClose={onClose} closable={!busy}
      footer={(
        <View style={styles.actions}>
          <Button title="取消" colorScheme={scheme} secondary grow disabled={busy} onPress={onClose} />
          <Button title={retry ? `重试${action}` : action} colorScheme={scheme} danger={shown?.kind === 'demolish'} grow busy={busy} onPress={onConfirm} />
        </View>
      )}>
      {lines.map(line => <Text key={line} style={styles.sheetLine}>{line}</Text>)}
      {error ? <Text style={styles.sheetError} accessibilityLiveRegion="assertive">{error}</Text> : null}
    </Sheet>
  );
}

const createStyles = (light: boolean) => StyleSheet.create({
  card: {
    position: 'absolute', left: spacing.md, right: spacing.md, bottom: spacing.md, padding: spacing.md, gap: spacing.sm,
    borderRadius: radius.md + 2, borderWidth: 2,
    backgroundColor: light ? lightHomeColors.sceneBubble : 'rgba(29, 32, 56, 0.94)',
    borderColor: light ? lightHomeColors.border : colors.borderHigh,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.body, fontWeight: '700', flexShrink: 1 },
  close: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  stats: { flexDirection: 'row', gap: spacing.sm },
  stat: {
    flex: 1, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderRadius: radius.sm,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
  },
  statLabel: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.small },
  statValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption, fontWeight: '700' },
  note: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.caption },
  actions: { flexDirection: 'row', gap: spacing.sm },
  hint: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.caption },
  warn: { color: light ? lightHomeColors.danger : colors.danger },
  sheetLine: { color: colors.text, fontSize: typography.body, marginBottom: spacing.sm },
  sheetError: { color: colors.dangerText, fontSize: typography.label, fontWeight: '600' },
});
const darkStyles = createStyles(false);
const lightStyles = createStyles(true);
