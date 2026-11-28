import { PropsWithChildren, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Icon } from '../components/Icon';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { CampusSnapshot, seasonLabel } from './campus';

/** 地图上方的校园状态：青禾币、今日建造 n/5、本月赛季分。连续记账天数沿用 Hud。 */
export function CampusBar({ campus, stale }: { campus: CampusSnapshot; stale: boolean }) {
  const full = campus.quota.used >= campus.quota.limit;
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const sprout = light ? lightHomeColors.success : colors.success;
  return (
    <View style={styles.bar}>
      <Stat icon={<Icon name="coin" size={16} />} label="青禾币" value={String(campus.coins)} />
      <Stat icon={<Icon name="sprout" size={16} color={full ? (light ? lightHomeColors.muted : colors.muted) : sprout} />} label="今日建造"
        value={`${Math.min(campus.quota.used, campus.quota.limit)}/${campus.quota.limit}`} spoken={`今日建造 ${campus.quota.used} 栋，上限 ${campus.quota.limit} 栋`} />
      <Stat icon={<Icon name="flag" size={16} color={light ? lightHomeColors.gold : colors.primary} />} label={seasonLabel(campus.season)} value={`${campus.seasonScore} 分`} />
      {stale ? <Text style={styles.stale} accessibilityLiveRegion="polite">未同步</Text> : null}
    </View>
  );
}

function Stat({ icon, label, value, spoken }: { icon: React.ReactNode; label: string; value: string; spoken?: string }) {
  const styles = useCampusStyles();
  return (
    <View style={styles.stat} accessible accessibilityLabel={spoken ?? `${label} ${value}`} accessibilityHint="青禾校园状态">
      {icon}
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={styles.statValue}>{value}</Text>
    </View>
  );
}

/** 预算与统计收进可展开的抽屉，首页主体让给校园。 */
export function Drawer({ title, children }: PropsWithChildren<{ title: string }>) {
  const [open, setOpen] = useState(false);
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  return (
    <View style={styles.drawer}>
      <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityHint={open ? '收起' : '展开'}
        accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)} style={styles.drawerHead}>
        <Icon name="wallet" size={18} color={light ? lightHomeColors.gold : colors.primary} />
        <Text style={styles.drawerTitle}>{title}</Text>
        <Icon name={open ? 'up' : 'down'} size={18} color={light ? lightHomeColors.textSecondary : colors.textSecondary} />
      </Pressable>
      {open ? <View style={styles.drawerBody}>{children}</View> : null}
    </View>
  );
}

const createStyles = (light: boolean) => StyleSheet.create({
  bar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  stat: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs,
    borderRadius: radius.round, backgroundColor: light ? lightHomeColors.surface : darkHomeColors.surface,
    borderWidth: 1, borderColor: light ? lightHomeColors.border : colors.border,
  },
  statLabel: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.small, fontWeight: '600' },
  statValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption, fontWeight: '700' },
  stale: { color: light ? lightHomeColors.gold : colors.warning, fontSize: typography.small, fontWeight: '600' },
  drawer: {
    borderRadius: radius.lg, overflow: 'hidden',
    backgroundColor: light ? lightHomeColors.surface : darkHomeColors.surface,
    borderWidth: 1, borderColor: light ? lightHomeColors.border : colors.border,
  },
  drawerHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md, minHeight: 48 },
  drawerTitle: { flex: 1, color: light ? lightHomeColors.text : colors.text, fontSize: typography.body, fontWeight: '700' },
  drawerBody: { gap: spacing.md, paddingHorizontal: spacing.md, paddingBottom: spacing.md },
});

const darkStyles = createStyles(false);
const lightStyles = createStyles(true);

function useCampusStyles() {
  return useHomeAppearance().appearance === 'light' ? lightStyles : darkStyles;
}
