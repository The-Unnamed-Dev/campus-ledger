import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Animated, Image, PanResponder, Pressable, StyleSheet, Text, View, type LayoutRectangle } from 'react-native';
import xiaohe from '../../assets/xiaohe-classification.png';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { radius, spacing, typography } from '../../theme/tokens';

const inset = spacing.sm;
const bottomInset = spacing.lg;
const dragThreshold = 6;
const origin = { x: 0, y: 0 };
type Point = typeof origin;
type Size = { width: number; height: number };
const emptySize = { width: 0, height: 0 };

export function ClassificationShortcut({ active, hidden, onPress, triggerRef, viewport }: {
  active: boolean;
  hidden: boolean;
  onPress: () => void;
  triggerRef: RefObject<ComponentRef<typeof Pressable> | null>;
  viewport: LayoutRectangle;
}) {
  const { palette } = useSettingsAppearance();
  const [translation] = useState(() => new Animated.ValueXY());
  const [shortcut, setShortcut] = useState<Size>(emptySize);
  const offset = useRef<Point>(origin);
  const start = useRef<Point>(origin);
  const limits = useRef<Point>(origin);
  const move = useCallback(({ x, y }: Point) => {
    const point = { x: Math.max(-limits.current.x, Math.min(0, x)), y: Math.max(-limits.current.y, Math.min(0, y)) };
    offset.current = point;
    translation.setValue(point);
  }, [translation]);

  useEffect(() => {
    limits.current = {
      x: Math.max(0, viewport.width - shortcut.width - inset * 2),
      y: Math.max(0, viewport.height - shortcut.height - inset - bottomInset),
    };
    move(offset.current);
  }, [move, shortcut, viewport]);

  const pan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, gesture) =>
      gesture.numberActiveTouches === 1 && Math.hypot(gesture.dx, gesture.dy) >= dragThreshold,
    onPanResponderGrant: () => { start.current = offset.current; },
    onPanResponderMove: (_, gesture) => move({ x: start.current.x + gesture.dx, y: start.current.y + gesture.dy }),
  }), [move]);

  return (
    <View pointerEvents={hidden ? 'none' : 'box-none'} accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
      style={[styles.overlay, { left: viewport.x, top: viewport.y, width: viewport.width, height: viewport.height }, hidden && styles.hidden]}>
      <Animated.View {...pan.panHandlers} onLayout={({ nativeEvent: { layout: { width, height } } }) => setShortcut({ width, height })}
        style={[styles.anchor, { transform: translation.getTranslateTransform() }]}>
        <Pressable ref={triggerRef} accessibilityRole="button" accessibilityLabel="自动分类"
          accessibilityHint={active ? '打开自动分类进度' : '打开自动分类面板，可拖动调整位置'}
          accessibilityState={{ busy: active }}
          onPress={onPress} style={({ pressed }) => [styles.target, pressed && styles.pressed]}>
          <Image source={xiaohe} resizeMode="contain" accessibilityIgnoresInvertColors
            accessible={false} importantForAccessibility="no" style={styles.avatar} />
          <View style={[styles.label, { backgroundColor: palette.surface, borderColor: palette.borderHigh }]}>
            <Text style={[styles.labelText, { color: palette.text }]}>自动分类</Text>
            {active ? <Text style={[styles.progress, { color: palette.textSecondary }]}>进行中</Text> : null}
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: 'absolute' },
  hidden: { opacity: 0 },
  anchor: { position: 'absolute', right: inset, bottom: bottomInset },
  target: { alignItems: 'center', maxWidth: 132 },
  pressed: { opacity: 0.78 },
  avatar: { width: 88, height: 88 },
  label: { alignItems: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderWidth: 1, borderRadius: radius.round },
  labelText: { fontSize: typography.label, fontWeight: '700', textAlign: 'center' },
  progress: { fontSize: typography.small, textAlign: 'center' },
});
