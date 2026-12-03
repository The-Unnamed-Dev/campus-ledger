import { ComponentProps, ComponentRef, PropsWithChildren, RefObject, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Icon } from '../components/Icon';
import { Button } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { CampusSnapshot, CampusWeather, campusWeather, seasonLabel } from './campus';
import { GROUND } from './campusArt';

/** 地图上方的校园状态：青禾币、今日建造 n/5、本月赛季分。连续记账天数沿用 Hud。 */
export function CampusBar({ campus, stale, onCoinsPress, coinsRef, onSeasonsPress, seasonsRef }: {
  campus: CampusSnapshot; stale: boolean; onCoinsPress: () => void; coinsRef?: ComponentProps<typeof Pressable>['ref'];
  onSeasonsPress?: () => void; seasonsRef?: ComponentProps<typeof Pressable>['ref'];
}) {
  const full = campus.quota.used >= campus.quota.limit;
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  const sprout = light ? lightHomeColors.success : colors.success;
  const { width, fontScale } = useWindowDimensions();
  const compact = width < 420 || fontScale > 1.1;
  return (
    <View style={styles.campusStatus}>
      <View style={styles.bar}>
        <Stat compact={compact} icon={<Icon name="coin" size={16} />} label="青禾币" value={String(campus.coins)}
          onPress={onCoinsPress} buttonRef={coinsRef} />
        <Stat compact={compact} icon={<Icon name="sprout" size={16} color={full ? (light ? lightHomeColors.muted : colors.muted) : sprout} />} label="今日建造"
          value={`${Math.min(campus.quota.used, campus.quota.limit)}/${campus.quota.limit}`} spoken={`今日建造 ${campus.quota.used} 栋，上限 ${campus.quota.limit} 栋`} />
        {!onSeasonsPress ? <Stat compact={compact} icon={<Icon name="flag" size={16} color={light ? lightHomeColors.gold : colors.primary} />}
          label={seasonLabel(campus.season)} value={`${campus.seasonScore} 分`} /> : null}
      </View>
      {onSeasonsPress ? (
        <Pressable ref={seasonsRef} accessibilityRole="button" accessibilityLabel={`校史馆 本月 ${campus.seasonScore} 分`}
          accessibilityHint="查看本月进度与往期合影" onPress={onSeasonsPress}
          style={({ pressed }) => [styles.postcard, pressed && styles.pressed]}>
          <Image source={GROUND[light ? 'day' : 'night']} resizeMode="cover" fadeDuration={0} accessibilityIgnoresInvertColors
            style={styles.postcardPhoto} accessible={false} importantForAccessibility="no" />
          <View style={styles.postcardText}>
            <Text style={styles.statValue}>校史馆</Text>
            <Text style={styles.statLabel}>{seasonLabel(campus.season)} · {campus.seasonScore} 成绩分</Text>
          </View>
          <Icon name="right" size={16} color={light ? lightHomeColors.success : colors.success} />
        </Pressable>
      ) : null}
      {stale ? <Text style={styles.stale} accessibilityLiveRegion="polite">未同步</Text> : null}
    </View>
  );
}

function Stat({ icon, label, value, spoken, compact, onPress, buttonRef }: {
  icon: React.ReactNode; label: string; value: string; spoken?: string; compact: boolean;
  onPress?: () => void; buttonRef?: ComponentProps<typeof Pressable>['ref'];
}) {
  const styles = useCampusStyles();
  const accessibilityLabel = spoken ?? `${label} ${value}`;
  const style = [styles.stat, compact && styles.compactStat];
  const content = (
    <>
      {icon}
      <View style={[styles.statText, compact && styles.compactStatText]}>
        <Text style={styles.statLabel}>{label}</Text>
        <Text style={styles.statValue}>{value}</Text>
      </View>
    </>
  );
  return onPress ? (
    <Pressable ref={buttonRef} style={({ pressed }) => [style, pressed && styles.pressed]} accessibilityRole="button"
      accessibilityLabel={accessibilityLabel} accessibilityHint="打开积分兑换" onPress={onPress}>
      {content}
    </Pressable>
  ) : <View style={style} accessible accessibilityLabel={accessibilityLabel} accessibilityHint="青禾校园状态">{content}</View>;
}

export function BudgetWeatherDetails({ weather, emptyBuildingProduction, action, onClose, returnFocus }: {
  weather: CampusWeather | null;
  emptyBuildingProduction: boolean;
  action?: { label: string; onPress: () => void };
  onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const styles = useCampusStyles();
  const { appearance } = useHomeAppearance();
  const report = weather ? campusWeather[weather] : null;
  return (
    <Sheet visible title="校园天气" appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}>
      <Text style={styles.weatherSummary} accessibilityLiveRegion="polite">
        {report?.production ?? '天气暂未同步'}
      </Text>
      {report && emptyBuildingProduction ? <Text style={styles.weatherSummary}>天气会影响地图上所有楼栋的产量。</Text> : null}
      {weather === 'cloudy' ? <Text style={styles.weatherSummary}>还没设置月预算。</Text> : null}
      {action ? <Button title={action.label} colorScheme={appearance} onPress={action.onPress} /> : null}
      <Button title="关闭" colorScheme={appearance} onPress={onClose} secondary />
    </Sheet>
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
  campusStatus: { gap: spacing.xs },
  bar: { flexDirection: 'row', alignItems: 'stretch', gap: spacing.xs },
  stat: {
    flex: 1, minWidth: 0, minHeight: 48, flexDirection: 'row', justifyContent: 'center', alignItems: 'center',
    gap: spacing.xs, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs,
    borderRadius: radius.round, backgroundColor: light ? lightHomeColors.surface : darkHomeColors.surface,
    borderWidth: 1, borderColor: light ? lightHomeColors.border : colors.border,
  },
  compactStat: { paddingHorizontal: spacing.xs },
  statText: { flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  compactStatText: { flexDirection: 'column', alignItems: 'flex-start', gap: 0 },
  pressed: { backgroundColor: light ? lightHomeColors.surfaceMuted : colors.surfaceHigh },
  statLabel: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.small, fontWeight: '600' },
  statValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption, fontWeight: '700' },
  postcard: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 50,
    paddingVertical: spacing.xs, paddingLeft: spacing.xs, paddingRight: spacing.sm,
    borderRadius: radius.md, borderWidth: 1, borderColor: light ? lightHomeColors.border : colors.border,
    backgroundColor: light ? lightHomeColors.surface : darkHomeColors.surface,
  },
  postcardPhoto: { width: 57, height: 40, borderRadius: radius.sm },
  postcardText: { flex: 1 },
  stale: { color: light ? lightHomeColors.gold : colors.warning, fontSize: typography.small, fontWeight: '600' },
  weatherSummary: {
    color: light ? lightHomeColors.text : colors.text, fontSize: typography.body,
  },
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
