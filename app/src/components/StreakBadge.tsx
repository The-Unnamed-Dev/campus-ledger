import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing, interpolate, useAnimatedStyle, useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import { useMotionReduced } from '../motion/MotionProvider';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { Icon } from './Icon';

const MILESTONE_DAYS = 7;
const FLAME_SIZE = 20;
const FRAME_DIM = 0.8;

export function StreakBadge({ days, active }: { days?: number; active: boolean }) {
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const flame = light ? lightHomeColors.streakFlame : darkHomeColors.streakFlame;
  const lit = days !== undefined && days >= MILESTONE_DAYS;
  const reduced = useMotionReduced();
  const lastConfirmedDays = useRef<number | undefined>(undefined);
  const pendingIgnition = useRef(false);
  const progress = useSharedValue(lit ? 1 : 0);
  const frameBrightness = useSharedValue(FRAME_DIM);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const pulseVisible = lit && active && foreground && !reduced;

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    setForeground(AppState.currentState === 'active');
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    frameBrightness.set(FRAME_DIM);
    if (pulseVisible) {
      frameBrightness.set(withRepeat(withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.sin) }), -1, true));
    }
  }, [frameBrightness, pulseVisible]);

  useLayoutEffect(() => {
    // A temporary unavailable summary does not erase the last confirmed count.
    if (days !== undefined && days !== lastConfirmedDays.current) {
      pendingIgnition.current = lastConfirmedDays.current === MILESTONE_DAYS - 1 && days === MILESTONE_DAYS;
      lastConfirmedDays.current = days;
    }
    if (!lit || reduced || AppState.currentState !== 'active') pendingIgnition.current = false;

    if (active && pendingIgnition.current) {
      pendingIgnition.current = false;
      progress.set(withTiming(1, { duration: 200, easing: Easing.bezier(0.23, 1, 0.32, 1) }));
    } else {
      progress.set(Number(lit && !pendingIgnition.current));
    }
  }, [active, days, lit, progress, reduced]);

  const flameScale = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(progress.get(), [0, 0.8, 1], [1, 1.06, 1]) }],
  }));
  const lightUp = useAnimatedStyle(() => ({ opacity: progress.get() }));
  const frameGlow = useAnimatedStyle(() => ({
    opacity: progress.get() * frameBrightness.get(),
  }));
  const label = days === undefined
    ? '连续记账天数暂时不可用'
    : `连续记账 ${days} 天，火焰${lit ? '已点亮' : '已熄灭'}`;

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      accessibilityHint="签到与记账分别统计"
      style={[styles.badge, light && styles.badgeLight]}
    >
      <Animated.View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[styles.frameGlow, light ? styles.frameGlowLight : styles.frameGlowDark, frameGlow]}
      />
      <Animated.View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[styles.flame, flameScale]}
      >
        <Icon name="flame" size={FLAME_SIZE} color={flame.off} />
        <Animated.View style={[StyleSheet.absoluteFill, lightUp]}>
          <Icon name="flame" size={FLAME_SIZE} color={flame.edge} fill={flame.fill} />
        </Animated.View>
      </Animated.View>
      <Text style={[styles.value, light && styles.valueLight]}>{days === 0 ? '-' : days ?? '—'}</Text>
      <Text style={[styles.unit, light && styles.unitLight]}>天</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
  },
  badgeLight: { backgroundColor: lightHomeColors.surfaceMuted, borderColor: lightHomeColors.border },
  flame: { width: FLAME_SIZE, height: FLAME_SIZE },
  frameGlow: {
    position: 'absolute',
    top: -1,
    right: -1,
    bottom: -1,
    left: -1,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  frameGlowDark: {
    borderColor: darkHomeColors.streakFrame.edge,
    boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 2, spreadDistance: 0, color: darkHomeColors.streakFrame.shadow }],
  },
  frameGlowLight: {
    borderColor: lightHomeColors.streakFrame.edge,
    boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 2, spreadDistance: 0, color: lightHomeColors.streakFrame.shadow }],
  },
  value: { color: colors.text, fontSize: typography.form, fontWeight: '700' },
  valueLight: { color: lightHomeColors.text },
  unit: { color: colors.textSecondary, fontSize: typography.chip },
  unitLight: { color: lightHomeColors.textSecondary },
});
