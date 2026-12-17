import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Animated, Image, PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';
import xiaohe from '../../assets/xiaohe-classification.png';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { radius, spacing, typography } from '../../theme/tokens';

const inset = spacing.sm;
// 底栏中央的记一笔按钮向上突出，气泡停靠和拖动时都要留出间距。
const bottomInset = spacing.xl + spacing.md;
const dragThreshold = 6;
const origin = { x: 0, y: 0 };
type Point = typeof origin;
type Size = { width: number; height: number };
const emptySize = { width: 0, height: 0 };

export function FilterShortcut({ range, direction, category, summary, hidden, disabled, expanded, onPress, triggerRef }: {
  range: string;
  direction: string;
  category: string;
  summary: string;
  hidden: boolean;
  disabled: boolean;
  expanded: boolean;
  onPress: () => void;
  triggerRef: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { palette } = useSettingsAppearance();
  const [translation] = useState(() => new Animated.ValueXY());
  const [viewport, setViewport] = useState<Size>(emptySize);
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
      style={[StyleSheet.absoluteFill, hidden && styles.hidden]}
      onLayout={({ nativeEvent: { layout: { width, height } } }) => setViewport({ width, height })}>
      <Animated.View {...pan.panHandlers} onLayout={({ nativeEvent: { layout: { width, height } } }) => setShortcut({ width, height })}
        style={[styles.anchor, { transform: translation.getTranslateTransform() }]}>
        <Pressable ref={triggerRef} accessibilityRole="button"
          accessibilityLabel={`筛选，时间段 ${range}，收支类型 ${direction}，分类 ${category}`}
          accessibilityHint="打开账单筛选面板，可拖动调整位置"
          accessibilityState={{ disabled, expanded }} disabled={disabled}
          onPress={onPress} style={({ pressed }) => [styles.target, pressed && styles.pressed]}>
          <Image source={xiaohe} resizeMode="contain" accessibilityIgnoresInvertColors
            accessible={false} importantForAccessibility="no" style={styles.avatar} />
          <View style={[styles.label, { backgroundColor: palette.surface, borderColor: palette.borderHigh }]}>
            <Text style={[styles.labelText, { color: palette.text }]} accessibilityLiveRegion="polite" numberOfLines={1} ellipsizeMode="tail">
              {`${range} · ${summary}`}
            </Text>
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { opacity: 0 },
  anchor: { position: 'absolute', right: inset, bottom: bottomInset },
  target: { alignItems: 'center', maxWidth: 184 },
  pressed: { opacity: 0.78 },
  avatar: { width: 88, height: 88 },
  label: { alignItems: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderWidth: 1, borderRadius: radius.round },
  labelText: { fontSize: typography.label, fontWeight: '700', textAlign: 'center' },
});
