import { ComponentRef, RefObject, useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { cancelAnimation, SharedValue, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import { Icon, type IconName } from '../components/Icon';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { Building, CampusSnapshot } from './campus';
import { buildingRect, siteOf } from './camera';

export type CampusPeople = {
  citizens: CampusSnapshot['citizens'];
  vault: NonNullable<CampusSnapshot['vault']>;
  opener: RefObject<ComponentRef<typeof Pressable> | null>;
  open: () => void;
  collect: () => void;
  refresh: () => void;
  retry: () => void;
  pending: boolean;
  disabled: boolean;
  reward?: { amount: number };
};

type MapProjection = {
  camX: SharedValue<number>;
  camY: SharedValue<number>;
  zoom: SharedValue<number>;
  width: number;
  height: number;
};

// 南门两柱之间，见矢量校园 vec-campus.js 的南门图层。
const GATE = { x: 1083, y: 2434 };
const PIN_HEIGHT = 40;

function Pin({ x, y, width, projection, label, icon, open, light }: {
  x: number; y: number; width: number; projection: MapProjection;
  label?: string; icon: IconName; open: () => void; light: boolean;
}) {
  const { camX, camY, zoom, width: viewWidth, height: viewHeight } = projection;
  const position = useAnimatedStyle(() => {
    const left = (x - camX.value) * zoom.value - width / 2;
    const top = (y - camY.value) * zoom.value - PIN_HEIGHT - 4;
    const visible = left >= 0 && left + width <= viewWidth && top >= 0 && top + PIN_HEIGHT <= viewHeight;
    return { display: visible ? 'flex' : 'none', transform: [{ translateX: left }, { translateY: top }] };
  });
  const color = light ? lightHomeColors.gold : colors.primary;
  return (
    <Animated.View style={[styles.pin, { width }, position]} importantForAccessibility="no-hide-descendants">
      <Pressable accessible={false} onPress={open} style={[styles.chip, styles.pinChip, chipColor(light)]}>
        <Icon name={icon} color={color} size={18} />
        {label ? <Text style={[styles.label, { color }]} numberOfLines={1}>{label}</Text> : null}
      </Pressable>
    </Animated.View>
  );
}

function chipColor(light: boolean) {
  return light ? { backgroundColor: lightHomeColors.surface, borderColor: lightHomeColors.goldBorder }
    : { backgroundColor: darkHomeColors.surface, borderColor: darkHomeColors.border };
}

export function CampusPeopleControls({ people, buildings, projection, light, reduced }: {
  people: CampusPeople; buildings: Building[]; projection?: MapProjection; light: boolean; reduced: boolean;
}) {
  const visitors = people.citizens.filter(item => item.status === 'visitor').length;
  const amount = people.vault.amount;
  const color = light ? lightHomeColors.text : colors.text;
  const coinColor = light ? lightHomeColors.gold : colors.primary;
  const canCollect = amount > 0 && !people.disabled && !people.pending;
  const bankLabel = people.pending ? '重试原操作' : amount > 0 ? `一键领取 ${amount}` : '金库 0';
  const bankA11y = people.pending ? bankLabel : amount > 0
    ? `一键领取全部 ${amount} 青禾币` : '金库待领取 0 青禾币，刷新金库';
  const bankAction = people.pending ? people.retry : amount > 0 ? people.collect : people.refresh;
  const float = useSharedValue(0);
  useEffect(() => {
    float.value = 0;
    if (people.reward && !reduced) float.value = withDelay(180, withTiming(1, { duration: 900 }));
    return () => cancelAnimation(float);
  }, [float, people.reward, reduced]);
  const floatStyle = useAnimatedStyle(() => ({
    opacity: 1 - float.value, transform: [{ translateY: -float.value * 22 }],
  }));

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      {projection && visitors > 0 ? <Pin {...GATE} width={104} projection={projection} icon="sprout"
        label={`${visitors} 位访客`} open={people.open} light={light} /> : null}
      {projection && canCollect ? buildings.filter(item => item.hourlyRate > 0).map(item => {
        const rect = buildingRect(siteOf(item.tile), item.family, item.level);
        return <Pin key={item.id} x={rect.x + rect.width / 2} y={rect.y} width={PIN_HEIGHT}
          projection={projection} icon="coin" open={people.collect} light={light} />;
      }) : null}
      <View style={styles.controls} pointerEvents="box-none">
        <Pressable ref={people.opener} accessibilityRole="button"
          accessibilityLabel={visitors ? `校园同学，${visitors} 位访客` : '校园同学'} onPress={people.open}
          accessibilityHint="打开访客与已入住同学的列表"
          style={[styles.chip, chipColor(light)]}>
          <Icon name="sprout" size={18} color={color} />
          <Text style={[styles.label, { color }]}>{visitors ? `访客 ${visitors}` : '同学'}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={bankA11y} onPress={bankAction}
          accessibilityHint={people.pending ? '继续确认上次操作' : amount > 0 ? '把金库里的青禾币转入钱包' : '查询当前可领取金额'}
          disabled={people.disabled} accessibilityState={{ disabled: people.disabled }}
          style={[styles.chip, chipColor(light), people.disabled && styles.disabled]}>
          <Icon name="coin" size={18} color={coinColor} />
          <Text style={[styles.label, { color }]}>{bankLabel}</Text>
        </Pressable>
        {people.reward && !reduced ? (
          <Animated.View style={[styles.reward, chipColor(light), floatStyle]} pointerEvents="none" importantForAccessibility="no-hide-descendants">
            <Text style={[styles.label, { color: coinColor }]}>+{people.reward.amount}</Text>
          </Animated.View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  controls: { position: 'absolute', left: spacing.md, top: spacing.md + 50, gap: spacing.xs, alignItems: 'flex-start', maxWidth: '48%' },
  pin: { position: 'absolute', left: 0, top: 0, height: PIN_HEIGHT },
  chip: { minHeight: 44, borderRadius: radius.round, borderWidth: 1, flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, gap: spacing.xs },
  pinChip: { minHeight: PIN_HEIGHT, flex: 1, paddingHorizontal: 0, justifyContent: 'center' },
  label: { fontSize: typography.caption, fontWeight: '700', flexShrink: 1 },
  disabled: { opacity: 0.7 },
  reward: { position: 'absolute', left: spacing.lg, bottom: 34, borderRadius: radius.round, borderWidth: 1,
    paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
});
