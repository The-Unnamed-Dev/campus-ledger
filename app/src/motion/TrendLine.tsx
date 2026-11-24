import { useEffect, useMemo } from 'react';
import { Polyline } from 'react-native-svg';
import Animated, { Easing, useAnimatedProps, useSharedValue, withTiming } from 'react-native-reanimated';
import { colors } from '../theme/tokens';
import { useMotionReduced } from './MotionProvider';
import { motion } from './primitives';

const AnimatedPolyline = Animated.createAnimatedComponent(Polyline);

export function TrendLine({ points }: { points: string }) {
  const reduced = useMotionReduced();
  const progress = useSharedValue(reduced ? 1 : 0);
  const length = useMemo(() => {
    const vertices = points.trim().split(/\s+/).map(pair => pair.split(',').map(Number));
    return vertices.slice(1).reduce((total, vertex, index) =>
      total + Math.hypot(vertex[0] - vertices[index][0], vertex[1] - vertices[index][1]), 0);
  }, [points]);
  useEffect(() => {
    progress.value = reduced ? 1 : 0;
    if (!reduced) progress.value = withTiming(1, { duration: motion.chart, easing: Easing.out(Easing.cubic) });
  }, [points, reduced, progress]);
  const animatedProps = useAnimatedProps(() => ({ strokeDashoffset: length * (1 - progress.value) }));
  return (
    <AnimatedPolyline
      points={points}
      fill="none"
      stroke={colors.primary}
      strokeWidth={2.4}
      strokeLinejoin="round"
      strokeLinecap="round"
      strokeDasharray={length > 0 ? [length, length] : undefined}
      animatedProps={animatedProps}
    />
  );
}
