import { StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { MotionPressable } from '../motion/primitives';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import type { Building } from './campus';
import { FAMILY_ART } from './campusLayout';
import { siteOf } from './camera';
import { MergeCheck, mergeCostFrom, refundOf, slotsOf, valueOf } from './gameRules';

const nameOf = (building: Building) => `${FAMILY_ART[building.family].name} Lv${building.level}`;

/**
 * 另一栋楼相对选中楼在画面上的方位（上、右下……）。服务端坐标是行优先的格子，和地图上楼位的摆放不一致，
 * 给用户看的只用画面方位。
 */
export function directionOf(from: Building, to: Building) {
  const a = siteOf(from.tile), b = siteOf(to.tile);
  const dx = b.footX - a.footX, dy = b.footY - a.footY;
  const angle = Math.atan2(dy, dx) * 180 / Math.PI;   // 0 = 右，90 = 下
  const names = ['右', '右下', '下', '左下', '左', '左上', '上', '右上'];
  return names[Math.round(((angle + 360) % 360) / 45) % 8];
}

/** 可合成的几栋按方位起名；同一方位有多栋时按远近加“近处 / 远处 / 第 n 栋”。 */
export function mateLabels(from: Building, mates: Building[]) {
  const distance = (to: Building) => {
    const a = siteOf(from.tile), b = siteOf(to.tile);
    return Math.hypot(b.footX - a.footX, b.footY - a.footY);
  };
  const groups = new Map<string, Building[]>();
  for (const mate of mates) {
    const dir = directionOf(from, mate);
    groups.set(dir, [...(groups.get(dir) ?? []), mate]);
  }
  const labels = new Map<string, string>();
  for (const [dir, list] of groups) {
    const sorted = [...list].sort((x, y) => distance(x) - distance(y));
    sorted.forEach((mate, index) => {
      const prefix = sorted.length === 1 ? '' : sorted.length === 2 ? (index === 0 ? '近处' : '远处') : `第 ${index + 1} 栋`;
      labels.set(mate.id, `${dir}方${prefix ? `${prefix}` : ''}的那栋`);
    });
  }
  return labels;
}

/** 合成按钮下方的一句说明：为什么不能合成，或者能和哪几栋合成。 */
export function mergeHint(check: MergeCheck, building: Building) {
  switch (check.kind) {
    case 'max': return '已是最高级 Lv5，不能再合成';
    case 'alone': return `再有一栋${nameOf(building)} 就能合成`;
    case 'short': return `合成要 ${check.cost} 青禾币，还差 ${check.need} 币`;
    case 'ok': return '点地图上的高亮楼选择合成对象';
  }
}

/** 地图底部的楼信息卡：种类、等级、员工、产量、结算价值，合成与拆除入口。 */
export function BuildingCard({ building, check, busy, bottom, onMerge, onDemolish, onClose, onHeight, confirmation }: {
  building: Building;
  check: MergeCheck;
  busy: boolean;
  bottom: number;
  onMerge: () => void;
  onDemolish: () => void;
  onClose: () => void;
  /** 卡片高度：地图据此把选中的楼和可合成的楼挪到卡片上方。 */
  onHeight?: (height: number) => void;
  confirmation?: Confirmation;
}) {
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const scheme = light ? 'light' : 'dark';
  const cost = mergeCostFrom(building.level);
  const canMerge = check.kind === 'ok';
  return (
    <View style={[styles.card, { bottom }]} testID="building-card" onLayout={event => onHeight?.(event.nativeEvent.layout.height)}>
      {confirmation ? <ConfirmationContent {...confirmation} busy={busy} /> : <>
      <View style={styles.head}>
        <Text style={styles.title} accessibilityRole="header">{nameOf(building)}</Text>
        <MotionPressable onPress={onClose} accessibilityRole="button" accessibilityLabel="收起楼信息" accessibilityHint="回到小禾的提示" hitSlop={8} style={styles.close}>
          <Icon name="x" size={18} color={light ? lightHomeColors.muted : colors.muted} />
        </MotionPressable>
      </View>
      <View style={styles.stats}>
        <Stat label="员工" value={`${building.staff.length}/${slotsOf(building.level)}`} spoken={`员工 ${building.staff.length} 人，岗位 ${slotsOf(building.level)} 个`} />
        <Stat label="产量" value={String(building.hourlyRate)} unit="币/时" spoken={`产量每小时 ${building.hourlyRate} 青禾币`} />
        <Stat label="价值" value={String(valueOf(building.level))} unit="币" spoken={`结算价值 ${valueOf(building.level)} 青禾币`} />
      </View>
      <View style={styles.actions}>
        <Button title={check.kind === 'max' ? '已满级' : `合成 · ${cost} 币`} colorScheme={scheme} grow compact fillHeight
          disabled={!canMerge} busy={busy} onPress={onMerge} />
        <Button title={`拆除 · 返还 ${refundOf(building.level)} 币`} colorScheme={scheme} secondary grow compact fillHeight busy={busy} onPress={onDemolish} />
      </View>
      <Text style={[styles.hint, check.kind === 'short' && styles.warn]} accessibilityLiveRegion="polite" testID="merge-hint">
        {mergeHint(check, building)}
      </Text>
      </>}
    </View>
  );
}

function Stat({ label, value, unit, spoken }: { label: string; value: string; unit?: string; spoken: string }) {
  const styles = useHomeAppearance().appearance === 'light' ? lightStyles : darkStyles;
  return (
    <View style={styles.stat} accessible accessibilityLabel={spoken} accessibilityHint="这栋楼的信息">
      <Text style={styles.statLabel}>{label}</Text>
      <View style={styles.statAmount}>
        <Text style={styles.statValue}>{value}</Text>
        {unit ? <Text style={styles.statUnit}>{unit}</Text> : null}
      </View>
    </View>
  );
}

export type Confirm =
  | { kind: 'merge'; a: Building; b: Building }
  | { kind: 'demolish'; target: Building };

interface Confirmation {
  action: Confirm;
  coins: number;
  error: string;
  retry: boolean;
  canChangeTarget: boolean;
  onSubmit: () => void;
  onBack: () => void;
}

/** 确认内容复用楼信息卡的位置，地图和合成对象始终可见。 */
function ConfirmationContent({ action, coins, busy, error, retry, canChangeTarget, onSubmit, onBack }: Confirmation & { busy: boolean }) {
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const scheme = light ? 'light' : 'dark';
  const merge = action.kind === 'merge';
  const cost = merge ? mergeCostFrom(action.a.level) : refundOf(action.target.level);
  const title = merge ? '合成升级' : '拆除这栋楼？';
  const result = merge
    ? `${nameOf(action.a)} × 2 → Lv${action.a.level + 1}`
    : `${nameOf(action.target)} · 返还 ${cost} 青禾币`;
  const description = merge
    ? `花费 ${cost} 青禾币，余额 ${coins} → ${coins - cost}。`
    : '拆除后无法恢复，地块空出，员工转为待业。';
  const detail = merge && canChangeTarget && !retry ? '点其他高亮楼可更换对象' : '';
  const submitLabel = merge ? '确认合成' : '确认拆除';
  const insufficient = merge && !retry && coins < cost;
  return (
    <>
      <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">{title}</Text>
      <Text style={styles.result}>{result}</Text>
      <Text style={[styles.hint, insufficient && styles.warn]}>{insufficient ? `还差 ${cost - coins} 青禾币` : description}</Text>
      {detail ? <Text style={styles.hint}>{detail}</Text> : null}
      {error ? <Text style={[styles.hint, styles.warn]} accessibilityLiveRegion="assertive">{error}</Text> : null}
      <View style={styles.actions}>
        <Button title="取消" colorScheme={scheme} secondary grow disabled={busy} onPress={onBack} />
        <Button title={retry ? `重试${submitLabel}` : submitLabel} colorScheme={scheme}
          danger={!merge} grow disabled={insufficient} busy={busy} onPress={onSubmit} />
      </View>
    </>
  );
}

const createStyles = (light: boolean) => StyleSheet.create({
  card: {
    position: 'absolute', left: spacing.md, right: spacing.md,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2, gap: spacing.sm,
    borderRadius: radius.md + 2, borderWidth: 2,
    backgroundColor: light ? lightHomeColors.sceneBubble : 'rgba(29, 32, 56, 0.94)',
    borderColor: light ? lightHomeColors.border : colors.borderHigh,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.body, fontWeight: '700', flexShrink: 1 },
  close: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  stats: { flexDirection: 'row', gap: spacing.sm },
  stat: {
    flex: 1, gap: spacing.xs,
    paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderRadius: radius.sm,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
  },
  statLabel: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.small },
  statAmount: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: spacing.xs },
  statValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption, fontWeight: '700', fontVariant: ['tabular-nums'], flexShrink: 1 },
  statUnit: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.small, flexShrink: 1 },
  actions: { flexDirection: 'row', gap: spacing.sm },
  hint: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.caption },
  warn: { color: light ? lightHomeColors.danger : colors.danger },
  result: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.label, fontWeight: '600' },
});
const darkStyles = createStyles(false);
const lightStyles = createStyles(true);
