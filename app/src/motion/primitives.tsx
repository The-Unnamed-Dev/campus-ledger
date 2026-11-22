import { ComponentProps, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useMotionReduced } from './MotionProvider';

export const motion = {
  press: 70,
  release: 140,
  enter: 220,
  exit: 180,
  toast: 300,
  chart: 1100,
  distance: 24,
} as const;

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

// Keep the original Pressable's hit target, ref, long press and accessibility.
// Feedback never delays onPress or changes the request/submission lifecycle.
export function MotionPressable({
  style, onPressIn, onPressOut, disabled, ...props
}: ComponentProps<typeof Pressable>) {
  const reduced = useMotionReduced();
  const inactive = Boolean(disabled || props.accessibilityState?.disabled);
  const [pressed, setPressed] = useState(false);
  const scale = useSharedValue(1);
  useEffect(() => {
    if (reduced || inactive) scale.value = 1;
  }, [reduced, inactive, scale]);
  const animatedStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  return (
    <AnimatedPressable
      {...props}
      disabled={inactive}
      style={[typeof style === 'function' ? style({ pressed }) : style, animatedStyle]}
      onPressIn={event => {
        setPressed(true);
        scale.value = reduced || inactive ? 1 : withTiming(0.97, { duration: motion.press });
        onPressIn?.(event);
      }}
      onPressOut={event => {
        setPressed(false);
        scale.value = reduced ? 1 : withTiming(1, { duration: motion.release });
        onPressOut?.(event);
      }}
    />
  );
}

// Retain only the visual surface during exit. Business state is committed by
// its existing handler immediately; reopening cancels the stale exit timer.
export function useModalMotion(visible: boolean) {
  const reduced = useMotionReduced();
  const [present, setPresent] = useState(visible);
  const progress = useSharedValue(visible && reduced ? 1 : 0);
  const shown = useRef(false);
  const currentVisible = useRef(visible);
  currentVisible.current = visible;
  const onShow = useCallback(() => {
    if (!currentVisible.current) return;
    shown.current = true;
    progress.value = reduced ? 1 : withTiming(1, {
      duration: motion.enter, easing: Easing.out(Easing.cubic),
    });
  }, [progress, reduced]);
  useEffect(() => {
    if (visible) {
      setPresent(true);
      if (reduced) progress.value = 1;
      // Start only after Android has created the Modal window; a rapid reopen
      // reuses the already shown window and reverses its current transition.
      else if (shown.current) onShow();
      else progress.value = 0;
      return;
    }
    progress.value = reduced ? 0 : withTiming(0, {
      duration: motion.exit,
      easing: Easing.out(Easing.cubic),
    });
    if (reduced) {
      shown.current = false;
      setPresent(false);
      return;
    }
    const timer = setTimeout(() => { shown.current = false; setPresent(false); }, motion.exit);
    return () => clearTimeout(timer);
  }, [visible, reduced, progress, onShow]);
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  const panelStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: (1 - progress.value) * motion.distance }],
  }));
  return { present, panelStyle, backdropStyle, onShow };
}

export function useToastMotion() {
  const reduced = useMotionReduced();
  const progress = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    progress.value = reduced ? 1 : withTiming(1, {
      duration: motion.toast,
      easing: Easing.bezier(0.2, 1.4, 0.4, 1),
    });
  }, [reduced, progress]);
  return useAnimatedStyle(() => ({
    opacity: Math.min(1, progress.value),
    transform: [
      { translateY: (1 - progress.value) * 6 },
      { scale: 0.9 + progress.value * 0.1 },
    ],
  }));
}
