import { ComponentProps, ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, ImageSourcePropType, LayoutChangeEvent, PanResponder, Pressable, StyleSheet, Text, Vibration, View } from 'react-native';
import Animated, { Easing, SharedValue, useAnimatedStyle, useSharedValue, withDelay, withSequence, withSpring, withTiming } from 'react-native-reanimated';
import { useMotionReduced } from '../motion/MotionProvider';
import { Icon } from '../components/Icon';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import background from '../assets/campus/background.webp';
import xiaohe from '../assets/xiaohe.jpg';
import { FAMILY_ART, WORLD } from './campusLayout';
import { Built, Building, entryLabel, Family } from './campus';
import { Camera, bubbleOpacity, buildingRect, clampCamera, fitCamera, paintOrder, siteOf, View as Viewport, zoomAt } from './camera';
import { PADS } from './campusPads';

const SPRITES: Record<Family, ImageSourcePropType> = {
  canteen: require('../assets/campus/canteen.webp'),
  bike_shed: require('../assets/campus/bike_shed.webp'),
  dorm: require('../assets/campus/dorm.webp'),
  clinic: require('../assets/campus/clinic.webp'),
  library: require('../assets/campus/library.webp'),
  bank: require('../assets/campus/bank.webp'),
  store: require('../assets/campus/store.webp'),
  court: require('../assets/campus/court.webp'),
  post: require('../assets/campus/post.webp'),
  work_center: require('../assets/campus/work_center.webp'),
  club: require('../assets/campus/club.webp'),
};

// 世界层按 BASE 缩小布局，避免创建 2172×2896 点的超大视图；镜头缩放再乘 zoom / BASE。
const BASE = 0.25;
const DROP = 220;        // 落地动画的起始高度（世界像素）
const STAGGER = 260;     // 多栋楼依次落地的间隔
const LABEL_MS = 3600;   // 楼顶标签停留时间
export const CAMERA_MS = 450;
// 小禾气泡占用的底部高度（头像 54 + 边距），取景时让开。
const BUBBLE_INSET = 86;

function summary(buildings: Building[]) {
  if (buildings.length === 0) return '青禾校园地图，还没有楼';
  const counts = new Map<string, number>();
  for (const item of buildings) {
    const name = FAMILY_ART[item.family].name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return `青禾校园地图，共 ${buildings.length} 栋楼：${[...counts].map(([name, n]) => `${name} ${n} 栋`).join('，')}`;
}

export function CampusMap({ buildings, arrivals, onSettle, height, bubble, onSettings, settingsRef }: {
  buildings: Building[];
  arrivals: Built[];
  onSettle: (ids: string[]) => void;
  height: number;
  bubble: string;
  onSettings: () => void;
  settingsRef?: ComponentProps<typeof Pressable>['ref'];
}) {
  const reduced = useMotionReduced();
  const light = useHomeAppearance().appearance === 'light';
  const chromeIconColor = light ? lightHomeColors.text : colors.bubble;
  const [view, setView] = useState<Viewport>();
  const viewRef = useRef<Viewport | undefined>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const frame = useRef<ComponentRef<typeof View>>(null);
  const camX = useSharedValue(0), camY = useSharedValue(0), zoom = useSharedValue(0.2);
  const touched = useRef(false);

  const fitKey = buildings.map(item => `${item.id}@${item.tile.x},${item.tile.y}`).sort().join('|');
  const moveTo = useCallback((target: Camera, animate: boolean) => {
    const timing = { duration: CAMERA_MS, easing: Easing.inOut(Easing.cubic) };
    camX.value = animate ? withTiming(target.x, timing) : target.x;
    camY.value = animate ? withTiming(target.y, timing) : target.y;
    zoom.value = animate ? withTiming(target.zoom, timing) : target.zoom;
  }, [camX, camY, zoom]);
  const fitted = useRef('');
  useEffect(() => {
    if (!view) return;
    const first = fitted.current === '';
    if (fitted.current === fitKey && touched.current) return;
    fitted.current = fitKey;
    touched.current = false;
    moveTo(fitCamera(buildings, view), !first && !reduced);
    // buildings 变化一定伴随 fitKey 变化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, view, reduced, moveTo]);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height: h } = event.nativeEvent.layout;
    if (!viewRef.current || viewRef.current.width !== width || viewRef.current.height !== h) {
      viewRef.current = { width, height: h, bottom: BUBBLE_INSET };
      fitted.current = '';
      setView({ width, height: h, bottom: BUBBLE_INSET });
    }
    frame.current?.measureInWindow?.((x: number, y: number) => { origin.current = { x, y }; });
  };

  const gesture = useRef<{ mode: 'none' | 'pan' | 'pinch'; start: Camera; x: number; y: number; distance: number }>(
    { mode: 'none', start: { x: 0, y: 0, zoom: 1 }, x: 0, y: 0, distance: 1 });
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { gesture.current.mode = 'none'; touched.current = true; },
    onPanResponderMove: event => {
      const current = viewRef.current;
      if (!current) return;
      const touches = event.nativeEvent.touches;
      const camera = { x: camX.value, y: camY.value, zoom: zoom.value };
      const g = gesture.current;
      if (touches.length >= 2) {
        const [a, b] = touches;
        const mid = { x: (a.pageX + b.pageX) / 2 - origin.current.x, y: (a.pageY + b.pageY) / 2 - origin.current.y };
        const distance = Math.max(1, Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY));
        if (g.mode !== 'pinch') Object.assign(g, { mode: 'pinch', start: camera, x: mid.x, y: mid.y, distance });
        const scaled = zoomAt(g.start, { x: g.x, y: g.y }, g.start.zoom * distance / g.distance, current);
        moveTo(clampCamera({ ...scaled, x: scaled.x - (mid.x - g.x) / scaled.zoom, y: scaled.y - (mid.y - g.y) / scaled.zoom }, current), false);
      } else if (touches.length === 1) {
        const [a] = touches;
        if (g.mode !== 'pan') Object.assign(g, { mode: 'pan', start: camera, x: a.pageX, y: a.pageY });
        moveTo(clampCamera({ ...g.start, x: g.start.x - (a.pageX - g.x) / g.start.zoom, y: g.start.y - (a.pageY - g.y) / g.start.zoom }, current), false);
      }
    },
    onPanResponderRelease: () => { gesture.current.mode = 'none'; },
    onPanResponderTerminate: () => { gesture.current.mode = 'none'; },
  }), [camX, camY, zoom, moveTo]);

  const world = useAnimatedStyle(() => ({
    transform: [
      { translateX: -camX.value * zoom.value },
      { translateY: -camY.value * zoom.value },
      { scale: zoom.value / BASE },
    ],
  }));

  const speech = useAnimatedStyle(() => ({
    opacity: view ? bubbleOpacity({ x: camX.value, y: camY.value, zoom: zoom.value }, view) : 1,
  }));

  const arriving = new Map(arrivals.map((item, index) => [item.building.id, { item, index }]));
  const sorted = paintOrder(buildings);
  const resetView = () => {
    if (!view) return;
    touched.current = false;
    moveTo(fitCamera(buildings, view), !reduced);
  };

  return (
    <View style={[styles.frame, light && styles.lightFrame, { height }]}>
      <View ref={frame} style={StyleSheet.absoluteFill} onLayout={onLayout}
        accessible accessibilityRole="image" accessibilityLabel={summary(buildings)}
        accessibilityHint="单指拖动查看校园，双指缩放；也可用“回到默认视角”按钮" {...responder.panHandlers}>
        {view ? (
          <Animated.View style={[styles.world, world]} pointerEvents="none">
            <Image source={background} style={styles.background} fadeDuration={0} accessibilityIgnoresInvertColors />
            {/* 地基先于所有楼画：盖楼后这块地的树和花被清理成铺砖，后排的楼可以压在前排地基上。 */}
            {buildings.map(item => (
              <Pad key={`pad-${item.id}`} building={item} order={arriving.get(item.id)?.index} reduced={reduced} />
            ))}
            {sorted.map(item => {
              const pending = arriving.get(item.id);
              return pending
                ? <Arrival key={item.id} building={item} order={pending.index} reduced={reduced} />
                : <Sprite key={item.id} building={item} />;
            })}
          </Animated.View>
        ) : null}
        {view ? arrivals.map((item, index) => (
          <Label key={item.building.id} built={item} order={index} camX={camX} camY={camY} zoom={zoom} reduced={reduced} viewWidth={view.width} />
        )) : null}
      </View>
      <Settler arrivals={arrivals} onSettle={onSettle} reduced={reduced} />
      <Pressable ref={settingsRef} accessibilityRole="button" accessibilityLabel="设置" accessibilityHint="打开设置"
        onPress={onSettings} style={[styles.chrome, styles.gear, light && styles.lightChrome]}>
        <Icon name="gear" size={22} color={chromeIconColor} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="回到默认视角" accessibilityHint="镜头重新框住全部楼和相邻空地"
        onPress={resetView} style={[styles.chrome, styles.reset, light && styles.lightChrome]}>
        <Icon name="search" size={20} color={chromeIconColor} />
      </Pressable>
      <Animated.View style={[styles.speech, speech]} pointerEvents="none" testID="xiaohe-speech">
        <Image accessibilityIgnoresInvertColors source={xiaohe} style={[styles.mascot, light && styles.lightMascot]} accessibilityLabel="小禾" accessibilityHint="校园向导" />
        <View style={[styles.bubble, light && styles.lightBubble]}>
          <Text style={[styles.bubbleText, light && styles.lightBubbleText]} accessibilityLiveRegion="polite">{bubble}</Text>
        </View>
      </Animated.View>
    </View>
  );
}

function rectOf(building: Building) {
  const rect = buildingRect(siteOf(building.tile), building.family);
  return { left: rect.x * BASE, top: rect.y * BASE, width: rect.width * BASE, height: rect.height * BASE };
}

function Sprite({ building }: { building: Building }) {
  const rect = rectOf(building);
  return (
    <View style={[styles.sprite, rect]}>
      <Image source={SPRITES[building.family]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors />
      {building.level > 1 ? <Text style={styles.level}>{`Lv${building.level}`}</Text> : null}
    </View>
  );
}

/**
 * 地基：已清理版底图中这块地的裁片（Codex 交付），盖在原底图上即为清理后的样子。
 * 新楼的地基在楼落地时淡入，像是落地时把地整平；已有的楼直接显示。
 */
function Pad({ building, order, reduced }: { building: Building; order?: number; reduced: boolean }) {
  const site = siteOf(building.tile);
  const animate = order !== undefined && !reduced;
  const opacity = useSharedValue(animate ? 0 : 1);
  useEffect(() => {
    if (!animate) { opacity.value = 1; return; }
    opacity.value = withDelay((order ?? 0) * STAGGER + 180, withTiming(1, { duration: 220 }));
  }, [animate, order, opacity]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const { x, y, width, height } = site.pad;
  return (
    <Animated.View style={[styles.sprite, { left: x * BASE, top: y * BASE, width: width * BASE, height: height * BASE }, style]}
      testID={`pad-${site.order}`}>
      <Image source={PADS[site.order]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors />
    </Animated.View>
  );
}

/** 新楼：从上方落下并回弹；“移除动画”开启时直接出现。 */
function Arrival({ building, order, reduced }: { building: Building; order: number; reduced: boolean }) {
  const lift = useSharedValue(reduced ? 0 : -DROP * BASE);
  const opacity = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (reduced) { lift.value = 0; opacity.value = 1; return; }
    const delay = order * STAGGER;
    opacity.value = withDelay(delay, withTiming(1, { duration: 120 }));
    lift.value = withDelay(delay, withSpring(0, { damping: 9, stiffness: 180, mass: 0.8 }));
    const timer = setTimeout(() => Vibration.vibrate(12), delay + 260);
    return () => clearTimeout(timer);
  }, [reduced, order, lift, opacity]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value, transform: [{ translateY: lift.value }] }));
  return (
    <Animated.View style={[styles.sprite, rectOf(building), style]} testID={`arrival-${building.id}`}>
      <Image source={SPRITES[building.family]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors />
    </Animated.View>
  );
}

/** 楼顶标签“餐饮 ¥12.5”：画在世界层之外，字号不随镜头缩放。 */
function Label({ built, order, camX, camY, zoom, reduced, viewWidth }: {
  built: Built; order: number; reduced: boolean; viewWidth: number;
  camX: SharedValue<number>; camY: SharedValue<number>; zoom: SharedValue<number>;
}) {
  const rect = buildingRect(siteOf(built.building.tile), built.building.family);
  const anchor = { x: rect.x + rect.width / 2, y: rect.y };
  const opacity = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (reduced) { opacity.value = 1; return; }
    opacity.value = withDelay(order * STAGGER + 280, withSequence(
      withTiming(1, { duration: 160 }), withDelay(LABEL_MS - 600, withTiming(0, { duration: 300 }))));
  }, [reduced, order, opacity]);
  const style = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [
      // 楼在地图边缘时标签收回视口内，不被裁掉。
      { translateX: Math.min(Math.max((anchor.x - camX.value) * zoom.value - LABEL_WIDTH / 2, 4), viewWidth - LABEL_WIDTH - 4) },
      { translateY: (anchor.y - camY.value) * zoom.value - 30 },
    ],
  }));
  const text = entryLabel(built.entry);
  return (
    <Animated.View style={[styles.label, style]} pointerEvents="none" accessible accessibilityHint="本次记账盖起的新楼" accessibilityLabel={`新楼落成：${FAMILY_ART[built.building.family].name}，${text}`}>
      <Text style={styles.labelText} numberOfLines={1}>{text}</Text>
    </Animated.View>
  );
}
const LABEL_WIDTH = 132;

/** 动画（或静态标签）播放完后把这批新楼移出队列。 */
function Settler({ arrivals, onSettle, reduced }: { arrivals: Built[]; onSettle: (ids: string[]) => void; reduced: boolean }) {
  const key = arrivals.map(item => item.building.id).join('|');
  useEffect(() => {
    if (!key) return;
    const ids = key.split('|');
    const timer = setTimeout(() => onSettle(ids), (reduced ? 0 : (ids.length - 1) * STAGGER + 280) + LABEL_MS);
    return () => clearTimeout(timer);
  }, [key, onSettle, reduced]);
  return null;
}

const styles = StyleSheet.create({
  frame: { marginHorizontal: -spacing.md, overflow: 'hidden', backgroundColor: darkHomeColors.surface, borderBottomWidth: 2, borderBottomColor: colors.border },
  lightFrame: { backgroundColor: lightHomeColors.surfaceMuted, borderBottomColor: lightHomeColors.border },
  world: { position: 'absolute', left: 0, top: 0, width: WORLD.width * BASE, height: WORLD.height * BASE, transformOrigin: 'left top' },
  background: { position: 'absolute', left: 0, top: 0, width: WORLD.width * BASE, height: WORLD.height * BASE },
  sprite: { position: 'absolute' },
  fill: { width: '100%', height: '100%' },
  level: {
    position: 'absolute', alignSelf: 'center', top: -6, paddingHorizontal: 4, borderRadius: radius.sm,
    backgroundColor: colors.primary, color: colors.onPrimary, fontSize: 8, fontWeight: '700',
  },
  label: {
    position: 'absolute', left: 0, top: 0, width: LABEL_WIDTH, alignItems: 'center',
  },
  labelText: {
    paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.round, overflow: 'hidden',
    backgroundColor: colors.bubble, borderWidth: 2, borderColor: colors.primary,
    color: colors.bubbleInk, fontSize: typography.label, fontWeight: '700',
  },
  chrome: {
    position: 'absolute', width: 42, height: 42, borderRadius: radius.md, backgroundColor: colors.scrim,
    borderWidth: 1, borderColor: colors.borderHigh, alignItems: 'center', justifyContent: 'center',
  },
  lightChrome: { backgroundColor: lightHomeColors.sceneControl, borderColor: lightHomeColors.border },
  gear: { right: spacing.md, top: spacing.md },
  reset: { right: spacing.md, top: spacing.md + 50 },
  speech: { position: 'absolute', left: spacing.md, right: spacing.md, bottom: spacing.md, flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  mascot: { width: 54, height: 54, borderRadius: radius.round, borderWidth: 3, borderColor: colors.bubble },
  bubble: {
    flexShrink: 1, backgroundColor: colors.bubble, borderWidth: 2, borderColor: colors.bubbleEdge,
    borderRadius: radius.md + 2, padding: spacing.sm,
  },
  bubbleText: { color: colors.bubbleInk, fontSize: typography.caption, fontWeight: '600' },
  lightMascot: { borderColor: lightHomeColors.goldBorder },
  lightBubble: { backgroundColor: lightHomeColors.sceneBubble, borderColor: lightHomeColors.border },
  lightBubbleText: { color: lightHomeColors.text },
});
