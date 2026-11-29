import { ComponentProps, ComponentRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, LayoutChangeEvent, PanResponder, Pressable, StyleSheet, Text, Vibration, View } from 'react-native';
import Animated, {
  cancelAnimation, Easing, SharedValue, useAnimatedStyle, useFrameCallback, useSharedValue, withDelay, withRepeat, withSequence, withSpring, withTiming,
} from 'react-native-reanimated';
import Svg, { Ellipse } from 'react-native-svg';
import { useMotionReduced } from '../motion/MotionProvider';
import { Icon } from '../components/Icon';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import xiaohe from '../assets/xiaohe.jpg';
import { FAMILY_ART, WORLD } from './campusLayout';
import { Built, Building, entryLabel } from './campus';
import { Camera, bubbleOpacity, buildingRect, clampCamera, fitCamera, paintOrder, siteOf, View as Viewport, widthFor, zoomAt } from './camera';
import { BUILDING_ART, GLOW, GROUND, Mode, Part, SCENERY } from './campusArt';
import { partMotion, phaseAt, restMotion } from './buildingMotion';
import { CampusAlbum } from './CampusAlbum';
import { Walker } from './Walker';
import { CAST, KIDS, objectZ, Occluder } from './walkers';

// 世界层按 BASE 缩小布局，避免创建 2172×2896 点的超大视图；镜头缩放再乘 zoom / BASE。
const BASE = 0.25;
/** 盖在所有东西上面的层：云影、夜间路灯光晕。 */
const TOP_Z = 100000;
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

export function CampusMap({ buildings, arrivals, onSettle, height, bubble, onSettings, settingsRef, active = true, ready = true }: {
  buildings: Building[];
  arrivals: Built[];
  onSettle: (ids: string[]) => void;
  height: number;
  bubble: string;
  onSettings: () => void;
  settingsRef?: ComponentProps<typeof Pressable>['ref'];
  /** 首页在前台时同学才走动、云才飘。 */
  active?: boolean;
  ready?: boolean;
}) {
  const reduced = useMotionReduced();
  const light = useHomeAppearance().appearance === 'light';
  const chromeIconColor = light ? lightHomeColors.text : colors.bubble;
  // 亮色首页配白天的校园，暗色首页配夜晚（亮窗、路灯）。
  const mode: Mode = light ? 'day' : 'night';
  const [view, setView] = useState<Viewport>();
  const viewRef = useRef<Viewport | undefined>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const frame = useRef<ComponentRef<typeof View>>(null);
  const camX = useSharedValue(0), camY = useSharedValue(0), zoom = useSharedValue(0.2);
  const touched = useRef(false);
  const [album, setAlbum] = useState(false);
  const albumRef = useRef<ComponentRef<typeof Pressable>>(null);
  // 楼上会动的小部件共用一个时钟（秒）；首页不在前台或“移除动画”时停住。
  const clock = useSharedValue(0);
  const running = useSharedValue(active && !reduced);
  const ticker = useFrameCallback(info => { clock.value += (info.timeSincePreviousFrame ?? 16) / 1000; }, false);
  useEffect(() => {
    running.value = active && !reduced;
    ticker.setActive(active && !reduced);
    // ticker、running 的引用在组件生命周期内不变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, reduced]);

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
  // 同学竖着走时要在这些东西前后换层：独立图层的景物 + 已盖的楼。
  const occluders = useMemo<Occluder[]>(() => [
    ...SCENERY.map(item => ({ y: item.y, x0: item.x0, x1: item.x1 })),
    ...buildings.map(item => {
      const rect = spriteRect(item, 'day');
      return { y: siteOf(item.tile).footY, x0: rect.x, x1: rect.x + rect.width };
    }),
  ], [buildings]);
  const resetView = () => {
    if (!view) return;
    touched.current = false;
    moveTo(fitCamera(buildings, view), !reduced);
  };

  return (
    <View style={[styles.frame, light && styles.lightFrame, { height }]}>
      <View ref={frame} style={StyleSheet.absoluteFill} onLayout={onLayout}
        accessible accessibilityRole="image" accessibilityLabel={ready ? summary(buildings) : '青禾校园预览'}
        accessibilityHint={ready ? '单指拖动查看校园，双指缩放；也可用“回到默认视角”按钮' : undefined}
        {...(ready ? responder.panHandlers : {})}>
        {view ? (
          <Animated.View style={[styles.world, world]} pointerEvents="none">
            {/* 地面图里已含影子和永远在最后面的景物；其余东西按脚底 y 用 zIndex 排前后（靠下的在前）。 */}
            <Image source={GROUND[mode]} style={styles.background} fadeDuration={0} accessibilityIgnoresInvertColors testID={`campus-ground-${mode}`} />
            <Scenery mode={mode} />
            {sorted.map(item => {
              const pending = arriving.get(item.id);
              return pending
                ? <Arrival key={item.id} building={item} order={pending.index} reduced={reduced} mode={mode} />
                : <Sprite key={item.id} building={item} mode={mode} clock={clock} running={running} />;
            })}
            {CAST.map((item, index) => (
              <Walker key={index} kid={KIDS[item.kid]} start={item.start} night={mode === 'night'} scale={BASE}
                occluders={occluders} active={active} reduced={reduced} testID={`walker-${index}`} />
            ))}
            <Cloud active={active} reduced={reduced} />
            {mode === 'night' ? <Glows /> : null}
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
      {ready ? <Pressable accessibilityRole="button" accessibilityLabel="回到默认视角" accessibilityHint="镜头重新框住全部楼和相邻空地"
        onPress={resetView} style={[styles.chrome, styles.reset, light && styles.lightChrome]}>
        <Icon name="search" size={20} color={chromeIconColor} />
      </Pressable> : null}
      {ready ? <Pressable ref={albumRef} accessibilityRole="button" accessibilityLabel="楼的图鉴" accessibilityHint="查看 11 种楼各等级的样子和解锁进度"
        onPress={() => setAlbum(true)} style={[styles.chrome, styles.albumButton, light && styles.lightChrome]} testID="campus-album-button">
        <Icon name="file" size={20} color={chromeIconColor} />
      </Pressable> : null}
      <CampusAlbum visible={ready && album} buildings={buildings} onClose={() => setAlbum(false)} returnFocus={albumRef} />
      <Animated.View style={[styles.speech, speech]} pointerEvents="none" testID="xiaohe-speech">
        <Image accessibilityIgnoresInvertColors source={xiaohe} style={[styles.mascot, light && styles.lightMascot]} accessibilityLabel="小禾" accessibilityHint="校园向导" />
        <View style={[styles.bubble, light && styles.lightBubble]}>
          <Text style={[styles.bubbleText, light && styles.lightBubbleText]} accessibilityLiveRegion="polite">{bubble}</Text>
        </View>
      </Animated.View>
    </View>
  );
}

/** 某栋楼当前等级的素材。 */
const artOf = (building: Building) => BUILDING_ART[building.family][Math.min(5, Math.max(1, building.level)) - 1];

/** 图片框（相对脚底、以楼种原宽为单位）按楼位上的显示宽度放到世界里。 */
function placeBox(building: Building, box: { left: number; top: number; width: number; height: number }) {
  const site = siteOf(building.tile);
  const width = widthFor(site, building.family, building.level);
  return { x: site.footX + box.left * width, y: site.footY + box.top * width, width: box.width * width, height: box.height * width };
}

/** 楼图片在世界中的位置（含影子、超出楼体的部分）：按楼位宽度把楼种原宽的图片框等比缩放。 */
function spriteRect(building: Building, mode: Mode) {
  return placeBox(building, artOf(building).box[mode]);
}

function layoutOf(rect: { x: number; y: number; width: number; height: number }) {
  return { left: rect.x * BASE, top: rect.y * BASE, width: rect.width * BASE, height: rect.height * BASE };
}

function Sprite({ building, mode, clock, running }: { building: Building; mode: Mode; clock: SharedValue<number>; running: SharedValue<boolean> }) {
  const art = artOf(building), z = objectZ(siteOf(building.tile).footY);
  const width = widthFor(siteOf(building.tile), building.family, building.level);
  return (
    <>
      <View style={[styles.sprite, layoutOf(spriteRect(building, mode)), { zIndex: z }]} testID={`building-${building.id}`}>
        <Image source={art[mode]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors testID={`building-${building.id}-lv${building.level}`} />
      </View>
      {/* 会动的小部件与楼同层、画在楼之后（层号相同时按渲染顺序在上面） */}
      {art.parts.map((part, index) => (
        <PartView key={index} part={part} rect={placeBox(building, part.box[mode])} unit={part.unit * width}
          mode={mode} z={z} clock={clock} running={running} />
      ))}
    </>
  );
}

/** 楼上会动的一个小部件：按矢量版的关键帧变换（转轴、周期、延迟与矢量版一致）。 */
function PartView({ part, rect, unit, mode, z, clock, running }: {
  part: Part; rect: { x: number; y: number; width: number; height: number }; unit: number; mode: Mode; z: number;
  clock: SharedValue<number>; running: SharedValue<boolean>;
}) {
  const [ox, oy] = part.box[mode].origin;
  const px = unit * BASE;   // 关键帧位移（矢量用户坐标）→ 布局点
  const { anim, period, delay } = part;
  const style = useAnimatedStyle(() => {
    const m = running.value ? partMotion(anim, phaseAt(clock.value, period, delay)) : restMotion(anim);
    return {
      opacity: m.opacity,
      transform: [
        { translateX: m.tx * px }, { translateY: m.ty * px }, { rotate: `${m.rot}deg` },
        { scaleX: m.sx }, { scaleY: m.sy }, { skewX: `${m.kx}deg` }, { skewY: `${m.ky}deg` },
      ],
    };
  });
  return (
    <Animated.Image source={part[mode]} fadeDuration={0} accessibilityIgnoresInvertColors testID="building-part"
      style={[styles.sprite, layoutOf(rect), { zIndex: z, transformOrigin: `${ox * 100}% ${oy * 100}%` }, style]} />
  );
}

/** 需要与楼、同学互相遮挡的景物（树、路灯、院墙……），其余的已烘进地面图。 */
const Scenery = memo(function SceneryLayer({ mode }: { mode: Mode }) {
  return SCENERY.map((item, index) => (
    <Image key={index} source={item[mode]} fadeDuration={0} accessibilityIgnoresInvertColors
      style={[styles.sprite, layoutOf(item.rect), { zIndex: objectZ(item.y) }]} />
  ));
});

/** 夜间路灯和门柱灯头的光晕，地面投光已烘入地面。 */
function Glows() {
  const { box } = GLOW;
  return GLOW.centers.map(([x, y]) => (
    <Image key={`${x},${y}`} source={GLOW.source} fadeDuration={0} accessibilityIgnoresInvertColors
      style={[styles.sprite, layoutOf({ x: x + box.left, y: y + box.top, width: box.width, height: box.height }), { zIndex: TOP_Z + 1 }]} />
  ));
}

/** 云影：两团淡淡的阴影一分钟飘过整个校园（与矢量版一致）。 */
const CLOUD = { x: -220, y: 340, width: 1380, height: 540 };
const CLOUD_MS = 60000;
function Cloud({ active, reduced }: { active: boolean; reduced: boolean }) {
  const t = useSharedValue(0.35);
  useEffect(() => {
    if (!active || reduced) return;
    // 从当前位置接着飘到头，再从头循环。
    const start = t.value % 1;
    t.value = start;
    t.value = withTiming(1, { duration: CLOUD_MS * (1 - start), easing: Easing.linear }, done => {
      if (!done) return;
      t.value = 0;
      t.value = withRepeat(withTiming(1, { duration: CLOUD_MS, easing: Easing.linear }), -1, false);
    });
    return () => cancelAnimation(t);
  }, [active, reduced, t]);
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: (-900 + 3500 * t.value) * BASE }, { translateY: (-300 + 2200 * t.value) * BASE }],
  }));
  return (
    <Animated.View pointerEvents="none" style={[styles.sprite, layoutOf(CLOUD), { zIndex: TOP_Z }, style]}>
      <Svg width="100%" height="100%" viewBox={`${CLOUD.x} ${CLOUD.y} ${CLOUD.width} ${CLOUD.height}`}>
        <Ellipse cx={400} cy={600} rx={600} ry={240} fill="#1d2440" opacity={0.07} />
        <Ellipse cx={760} cy={700} rx={380} ry={170} fill="#1d2440" opacity={0.05} />
      </Svg>
    </Animated.View>
  );
}

/** 新楼：从上方落下并回弹；“移除动画”开启时直接出现。 */
function Arrival({ building, order, reduced, mode }: { building: Building; order: number; reduced: boolean; mode: Mode }) {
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
    <Animated.View style={[styles.sprite, layoutOf(spriteRect(building, mode)), { zIndex: objectZ(siteOf(building.tile).footY) }, style]}
      testID={`arrival-${building.id}`}>
      <Image source={artOf(building)[mode]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors />
    </Animated.View>
  );
}

/** 楼顶标签“餐饮 ¥12.5”：画在世界层之外，字号不随镜头缩放。 */
function Label({ built, order, camX, camY, zoom, reduced, viewWidth }: {
  built: Built; order: number; reduced: boolean; viewWidth: number;
  camX: SharedValue<number>; camY: SharedValue<number>; zoom: SharedValue<number>;
}) {
  const rect = buildingRect(siteOf(built.building.tile), built.building.family, built.building.level);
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
  albumButton: { right: spacing.md, top: spacing.md + 100 },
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
