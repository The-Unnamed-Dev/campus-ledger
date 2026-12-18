import { ComponentProps, ComponentRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { Image, LayoutChangeEvent, PanResponder, Pressable, StyleSheet, Text, Vibration, View } from 'react-native';
import Animated, {
  cancelAnimation, Easing, SharedValue, useAnimatedStyle, useFrameCallback, useSharedValue, withDelay, withRepeat, withSequence, withSpring, withTiming,
} from 'react-native-reanimated';
import Svg, { Ellipse } from 'react-native-svg';
import { afterTabPaint, type ScheduleFocusRefresh } from '../navigation/afterTabPaint';
import { useMotionReduced } from '../motion/MotionProvider';
import { Icon } from '../components/Icon';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors, xiaoheAvatarBorder } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import xiaohe from '../assets/xiaohe.jpg';
import { FAMILY_ART, WORLD } from './campusLayout';
import { Built, Building, CampusWeather, campusWeather, entryLabel, type Citizen } from './campus';
import { Camera, buildingAt, buildingRect, clampCamera, fitCamera, paintOrder, placeBuildingBox, screenToWorld, siteOf, View as Viewport, widthFor, zoomAt } from './camera';
import { BuildingCard, Confirm, mateLabels } from './BuildingPanel';
import { MergeCheck, keeperOf, mergeCheck } from './gameRules';
import type { ActionOutcome, CampusEffect } from './useCampus';
import { BUILDING_ART, GLOW, GROUND, Mode, Part, SCENERY } from './campusArt';
import { partMotion, phaseAt, restMotion } from './buildingMotion';
import { CampusAlbum } from './CampusAlbum';
import { CampusPeople, CampusPeopleControls, PEOPLE_TOOLBAR_MIN_HEIGHT } from './CampusPeopleControls';
import { Walker } from './Walker';
import { CAST, KIDS, citizenKid, objectZ, Occluder } from './walkers';
import { WeatherAir, WeatherGround, WeatherScreen } from './CampusWeather';
import { isRain, UMBRELLAS, weatherLook } from './campusWeatherScene';

// 世界层按 BASE 缩小布局，避免创建 2172×2896 点的超大视图；镜头缩放再乘 zoom / BASE。
const BASE = 0.25;
/** 盖在所有东西上面的层：云影、夜间路灯光晕。 */
const TOP_Z = 100000;
const DROP = 220;        // 落地动画的起始高度（世界像素）
const STAGGER = 260;     // 多栋楼依次落地的间隔
const LABEL_MS = 3600;   // 楼顶标签停留时间
export const CAMERA_MS = 450;
const MASCOT_SIZE = 48;
/** 手指移动不超过这么多点、且只有一根手指，算一次点按（选楼）。 */
const TAP_SLOP = 8;
/** 合成、拆除动画：被并掉 / 拆掉的楼退场 450ms，保留的楼随后弹起；总时长后通知首页再同步。 */
const LEAVE_MS = 450;
const EFFECT_MS = 950;

/** 首页传给地图的合成、拆除能力；不传时地图只能看、不能点楼。 */
export interface CampusActions {
  coins: number;
  busy: boolean;
  effect: CampusEffect | null;
  merge: (a: Building, b: Building) => Promise<ActionOutcome>;
  demolish: (target: Building) => Promise<ActionOutcome>;
  onEffectDone: () => void;
  onMessage: (text: string) => void;
}

function summary(buildings: Building[]) {
  if (buildings.length === 0) return '青禾校园地图，还没有楼';
  const counts = new Map<string, number>();
  for (const item of buildings) {
    const name = FAMILY_ART[item.family].name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return `青禾校园地图，共 ${buildings.length} 栋楼：${[...counts].map(([name, n]) => `${name} ${n} 栋`).join('，')}`;
}

export const CampusMap = memo(function CampusMapView({
  buildings, arrivals, onSettle, height, bubble, bubbleDetail, showBuildTip = false, onDismissBuildTip,
  onAsk, onSettings, settingsRef,
  active = true, ready = true, scheduleMotion, actions, announcement, weather, people,
}: {
  buildings: Building[];
  arrivals: Built[];
  onSettle: (ids: string[]) => void;
  height: number;
  bubble: string;
  bubbleDetail?: string;
  showBuildTip?: boolean;
  onDismissBuildTip?: () => void;
  onAsk?: () => void;
  onSettings: () => void;
  settingsRef?: ComponentProps<typeof Pressable>['ref'];
  announcement?: { open: () => void; opener: ComponentProps<typeof Pressable>['ref']; unread: boolean };
  weather?: { kind: CampusWeather; open: () => void; opener: ComponentProps<typeof Pressable>['ref'] };
  people?: CampusPeople;
  /** 测试或独立地图可直接控制动效。首页由导航焦点控制。 */
  active?: boolean;
  scheduleMotion?: ScheduleFocusRefresh;
  ready?: boolean;
  actions?: CampusActions;
}) {
  const reduced = useMotionReduced();
  const light = useHomeAppearance().appearance === 'light';
  const chromeIconColor = light ? lightHomeColors.text : colors.bubble;
  // 亮色首页配白天的校园，暗色首页配夜晚（亮窗、路灯）。
  const mode: Mode = light ? 'day' : 'night';
  // 天气画面跟着服务端天气和亮暗外观走（#180）；没有天气数据时不画。
  const look = weather ? weatherLook(weather.kind, mode) : null;
  const [size, setSize] = useState<Omit<Viewport, 'bottom'>>();
  const [toolbarHeight, setToolbarHeight] = useState(PEOPLE_TOOLBAR_MIN_HEIGHT);
  const cardBottom = people ? spacing.md + toolbarHeight + spacing.sm : spacing.md;
  const view = useMemo(() => size && { ...size, bottom: cardBottom + spacing.sm }, [size, cardBottom]);
  const viewRef = useRef<Viewport | undefined>(undefined);
  viewRef.current = view;
  const origin = useRef({ x: 0, y: 0 });
  const frame = useRef<ComponentRef<typeof View>>(null);
  const camX = useSharedValue(0), camY = useSharedValue(0), zoom = useSharedValue(0.2);
  const touched = useRef(false);
  const [album, setAlbum] = useState(false);
  const [speechExpanded, setSpeechExpanded] = useState(true);
  const albumRef = useRef<ComponentRef<typeof Pressable>>(null);
  // 选楼与确认共用一张地图信息卡。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState({ text: '', retry: false });
  const [cardHeight, setCardHeight] = useState(0);
  const selected = actions ? buildings.find(item => item.id === selectedId) : undefined;
  const cardBuilding = selected ?? (confirm?.kind === 'merge' ? confirm.a : confirm?.target);
  const check: MergeCheck | undefined = selected && actions ? mergeCheck(buildings, actions.coins, selected) : undefined;
  const mates = check && (check.kind === 'ok' || check.kind === 'short') ? check.mates : [];
  const kept = confirm?.kind === 'merge' ? keeperOf(confirm.a, confirm.b) : undefined;
  const used = confirm?.kind === 'merge' ? (kept?.id === confirm.a.id ? confirm.b : confirm.a) : undefined;
  const effect = actions?.effect ?? null;
  useEffect(() => {
    // 请求在途或结果未知时保留同一确认，以便按原键重试。
    if (selectedId && !selected && !actions?.busy && !confirmError.retry) {
      setSelectedId(null);
      setConfirm(null);
    }
  }, [selectedId, selected, actions?.busy, confirmError.retry]);
  const openConfirm = (next: Confirm) => { setConfirmError({ text: '', retry: false }); setConfirm(next); };
  const chooseMate = (target: Building) => {
    if (selected && check?.kind === 'ok' && !actions?.busy && !confirmError.retry && confirm?.kind !== 'demolish') {
      openConfirm({ kind: 'merge', a: selected, b: target });
    }
  };
  const onTap = (target: Building | undefined) => {
    if (!actions || actions.busy) return;
    if (target && check?.kind === 'ok' && mates.some(item => item.id === target.id)) {
      chooseMate(target);
      return;
    }
    if (confirm) return;
    // 点楼选中；再点同一栋或点空地收起。
    setSelectedId(target && target.id !== selectedId ? target.id : null);
  };
  const tapRef = useRef(onTap);
  tapRef.current = onTap;
  const startMerge = () => {
    if (!selected || check?.kind !== 'ok') return;
    const originSite = siteOf(selected.tile);
    const distance = (item: Building) => {
      const site = siteOf(item.tile);
      return Math.hypot(site.footX - originSite.footX, site.footY - originSite.footY);
    };
    const closest = check.mates.reduce((nearest, mate) => distance(mate) < distance(nearest) ? mate : nearest);
    chooseMate(closest);
  };
  const runConfirm = async () => {
    if (!actions || !confirm) return;
    const outcome = confirm.kind === 'merge' ? await actions.merge(confirm.a, confirm.b) : await actions.demolish(confirm.target);
    if (outcome.status === 'retry') { setConfirmError({ text: outcome.message, retry: true }); return; }
    setConfirm(null);
    setConfirmError({ text: '', retry: false });
    // 合成后保留行优先靠前的一栋，卡片跟着它显示新等级；拆除或失败则收起。
    setSelectedId(outcome.status === 'done' && confirm.kind === 'merge' ? keeperOf(confirm.a, confirm.b).id : null);
    if (outcome.message) actions.onMessage(outcome.message);
  };
  const clock = useSharedValue(0);
  const running = useSharedValue(false);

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
    if (effect) {
      fitted.current = fitKey;
      return;
    }
    const first = fitted.current === '';
    if (fitted.current === fitKey && touched.current) return;
    fitted.current = fitKey;
    touched.current = false;
    moveTo(fitCamera(buildings, view), !first && !reduced);
    // buildings 变化一定伴随 fitKey 变化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, view, reduced, moveTo, effect]);

  // 楼已经在卡片上方时保持当前镜头，避免在确认时又移动一次。
  const focusKey = [selected?.id, kept?.id, used?.id].join('|');
  useEffect(() => {
    if (!view || !selected || !cardHeight || effect) return;
    const targets = kept && used ? [kept, used] : [selected, ...mates];
    const bottom = (view.bottom ?? 0) + cardHeight;
    const camera = { x: camX.value, y: camY.value, zoom: zoom.value };
    const visible = targets.every(item => {
      const rect = buildingRect(siteOf(item.tile), item.family, item.level);
      return (rect.x - camera.x) * camera.zoom >= 0 &&
        (rect.x + rect.width - camera.x) * camera.zoom <= view.width &&
        (rect.y - camera.y) * camera.zoom >= 0 &&
        (rect.y + rect.height - camera.y) * camera.zoom <= view.height - bottom;
    });
    if (visible) return;
    touched.current = true;
    moveTo(fitCamera(targets, { ...view, bottom }), !reduced);
    // 只在选中的楼、合成对象或卡片高度变化时取景。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, cardHeight, view]);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height: h } = event.nativeEvent.layout;
    if (!viewRef.current || viewRef.current.width !== width || viewRef.current.height !== h) {
      fitted.current = '';
      setSize({ width, height: h });
    }
    frame.current?.measureInWindow?.((x: number, y: number) => { origin.current = { x, y }; });
  };

  const gesture = useRef<{
    mode: 'none' | 'pan' | 'pinch'; start: Camera; x: number; y: number; distance: number;
    tap: { x: number; y: number; pageX: number; pageY: number } | null;
  }>({ mode: 'none', start: { x: 0, y: 0, zoom: 1 }, x: 0, y: 0, distance: 1, tap: null });
  const buildingsRef = useRef(buildings);
  buildingsRef.current = buildings;
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: event => {
      const { locationX, locationY, pageX, pageY } = event.nativeEvent;
      gesture.current.mode = 'none';
      gesture.current.tap = { x: locationX, y: locationY, pageX, pageY };
      touched.current = true;
    },
    onPanResponderMove: event => {
      const current = viewRef.current;
      if (!current) return;
      const touches = event.nativeEvent.touches;
      const camera = { x: camX.value, y: camY.value, zoom: zoom.value };
      const g = gesture.current;
      // 两指或拖出几个点就不再算点按。
      if (g.tap && (touches.length >= 2 || (touches.length === 1 &&
        Math.hypot(touches[0].pageX - g.tap.pageX, touches[0].pageY - g.tap.pageY) > TAP_SLOP))) g.tap = null;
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
    onPanResponderRelease: () => {
      const g = gesture.current;
      g.mode = 'none';
      if (!g.tap) return;
      const point = screenToWorld(g.tap, { x: camX.value, y: camY.value, zoom: zoom.value });
      g.tap = null;
      tapRef.current(buildingAt(buildingsRef.current, point));
    },
    onPanResponderTerminate: () => { gesture.current.mode = 'none'; gesture.current.tap = null; },
  }), [camX, camY, zoom, moveTo]);

  const world = useAnimatedStyle(() => ({
    transform: [
      { translateX: -camX.value * zoom.value },
      { translateY: -camY.value * zoom.value },
      { scale: zoom.value / BASE },
    ],
  }));

  // 普通建议给楼信息卡让位，临时的建楼提示仍可显示在地图下方。
  const showMascot = !cardBuilding || showBuildTip;
  const showSpeech = showMascot && (speechExpanded || showBuildTip);
  const detail = speechExpanded ? bubbleDetail : undefined;
  const toggleSpeech = () => {
    if (showBuildTip) onDismissBuildTip?.();
    setSpeechExpanded(!showSpeech);
  };

  const arriving = useMemo(() => new Map(arrivals.map((item, index) => [item.building.id, { item, index }])), [arrivals]);
  // 读屏可按地块顺序选楼，也可直接在同一张地图上按画面方位选合成对象。
  const ordered = useMemo(() => [...buildings].sort((a, b) => (a.tile.y * 5 + a.tile.x) - (b.tile.y * 5 + b.tile.x)), [buildings]);
  const labels = selected && check?.kind === 'ok' ? mateLabels(selected, mates) : new Map<string, string>();
  const a11yActions = actions && buildings.length ? [
    { name: 'nextBuilding', label: '选下一栋楼' },
    ...Array.from(labels, ([id, label]) => ({ name: `merge:${id}`, label: `与${label}合成` })),
  ] : undefined;
  const onA11yAction = (event: { nativeEvent: { actionName: string } }) => {
    const { actionName } = event.nativeEvent;
    const mate = mates.find(item => actionName === `merge:${item.id}`);
    if (mate) { chooseMate(mate); return; }
    if (actionName !== 'nextBuilding' || !ordered.length || confirm) return;
    const index = ordered.findIndex(item => item.id === selectedId);
    setSelectedId(ordered[(index + 1) % ordered.length].id);
  };
  const sorted = useMemo(() => paintOrder(buildings), [buildings]);
  const residents = useMemo(() => (people?.citizens ?? []).filter(item => item.status === 'resident')
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, CAST.length), [people?.citizens]);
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

  const ambient = { active, clock, mode, occluders, reduced, residents, running, rain: !!look && isRain(look) };

  const map = (
    <View style={[styles.frame, light && styles.lightFrame, { height }]} testID="campus-map-frame">
      <View ref={frame} style={StyleSheet.absoluteFill} onLayout={onLayout}
        accessible accessibilityRole="image" accessibilityLabel={ready ? summary(buildings) : '青禾校园预览'}
        accessibilityHint={!ready ? undefined : actions ? '选择楼查看详情；选择高亮楼预览合成' : '单指拖动查看校园，双指缩放'}
        accessibilityActions={ready ? a11yActions : undefined}
        onAccessibilityAction={ready ? onA11yAction : undefined} testID="campus-map"
        {...(ready ? responder.panHandlers : {})}>
        {view ? (
          <Animated.View style={[styles.world, world]} pointerEvents="none">
            {/* 地面图里已含影子和永远在最后面的景物；其余东西按脚底 y 用 zIndex 排前后（靠下的在前）。 */}
            <Image source={GROUND[mode]} style={styles.background} fadeDuration={0} accessibilityIgnoresInvertColors testID={`campus-ground-${mode}`} />
            <Scenery mode={mode} />
            {look ? <WeatherGround look={look} clock={clock} scale={BASE} zIndex={1} /> : null}
            {selected ? <Ring building={selected} tone={used?.id === selected.id ? 'mate' : 'selected'} reduced={reduced || !!used} light={light} /> : null}
            {mates.map(item => <Ring key={item.id} building={item} tone={kept?.id === item.id ? 'selected' : check?.kind === 'ok' ? 'mate' : 'muted'}
              reduced={reduced || used?.id === item.id} light={light} />)}
            {sorted.map(item => {
              const pending = arriving.get(item.id);
              if (effect?.kind === 'merge' && effect.kept.id === item.id) {
                return <Upgrade key={`${item.id}@${item.level}`} building={item} mode={mode} reduced={reduced} />;
              }
              return pending
                ? <Arrival key={item.id} building={item} order={pending.index} reduced={reduced} mode={mode} />
                : <Sprite key={item.id} building={item} mode={mode} clock={clock} running={running} />;
            })}
            {effect && !buildings.some(item => item.id === effect.removed.id) ? (
              <Ghost key={effect.removed.id} building={effect.removed} mode={mode} reduced={reduced}
                toward={effect.kind === 'merge' ? effect.kept : undefined} />
            ) : null}
            {scheduleMotion ? <FocusedCampusMotion {...ambient} schedule={scheduleMotion} /> : <CampusMotion {...ambient} />}
            {mode === 'night' ? <Glows /> : null}
            {look ? <WeatherAir look={look} clock={clock} scale={BASE} zIndex={TOP_Z} /> : null}
            {kept && used ? <>
              <MergeMarker building={kept} label="原地升级" kept light={light} />
              <MergeMarker building={used} label="参与合成" light={light} />
            </> : null}
          </Animated.View>
        ) : null}
        {view && look ? <WeatherScreen look={look} clock={clock} width={view.width} height={view.height} /> : null}
        {view ? arrivals.map((item, index) => (
          <Label key={item.building.id} built={item} order={index} camX={camX} camY={camY} zoom={zoom} reduced={reduced} viewWidth={view.width} />
        )) : null}
      </View>
      <Settler arrivals={arrivals} onSettle={onSettle} reduced={reduced} />
      {actions ? <EffectTimer effect={effect} reduced={reduced} onDone={actions.onEffectDone} /> : null}
      {people ? <CampusPeopleControls people={people} buildings={buildings} light={light} reduced={reduced}
        onHeight={setToolbarHeight}
        projection={view && { camX, camY, zoom, width: view.width, height: view.height }} /> : null}
      {weather ? (
        <Pressable ref={weather.opener} accessibilityRole="button" accessibilityLabel={`校园天气：${campusWeather[weather.kind].label}`}
          accessibilityHint="查看青禾币产量影响" onPress={weather.open}
          style={[styles.chrome, styles.weatherBadge, light && styles.lightChrome]}>
          <Icon name={weather.kind} size={20} color={chromeIconColor} />
        </Pressable>
      ) : null}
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
      {announcement ? (
        <Pressable ref={announcement.opener} accessibilityRole="button"
          accessibilityLabel={announcement.unread ? '公告栏，有未读公告' : '公告栏'}
          accessibilityHint="打开公告栏查看公告"
          hitSlop={3}
          onPress={announcement.open} style={[styles.chrome, styles.announcementButton, light && styles.lightChrome]}>
          <Icon name="bell" size={22} color={chromeIconColor} />
          {announcement.unread ? <View style={styles.unreadDot} importantForAccessibility="no" pointerEvents="none" /> : null}
        </Pressable>
      ) : null}
      <CampusAlbum visible={ready && album} buildings={buildings} onClose={() => setAlbum(false)} returnFocus={albumRef} />
      {actions && cardBuilding ? (
        <BuildingCard building={cardBuilding} bottom={cardBottom}
          check={check ?? { kind: 'alone' }} busy={actions.busy}
          onMerge={startMerge} onDemolish={() => openConfirm({ kind: 'demolish', target: cardBuilding })}
          onClose={() => setSelectedId(null)}
          confirmation={confirm ? {
            action: confirm, coins: actions.coins, error: confirmError.text, retry: confirmError.retry,
            canChangeTarget: mates.length > 1,
            onSubmit: () => { runConfirm().catch(() => undefined); },
            onBack: () => { setConfirm(null); setConfirmError({ text: '', retry: false }); },
          } : undefined}
          onHeight={h => setCardHeight(Math.round(h))} />
      ) : null}
    </View>
  );
  return (
    <>
      {map}
      {showMascot ? (
        <View testID="xiaohe-row" style={styles.xiaoheRow}>
          <Pressable accessibilityRole="button" accessibilityLabel="小禾头像" accessibilityState={{ expanded: showSpeech }}
            accessibilityHint={showSpeech ? '收起小禾的话' : '展开小禾的话'} onPress={toggleSpeech}>
            <Image accessibilityIgnoresInvertColors source={xiaohe} style={[styles.mascot, light && styles.lightMascot]}
              importantForAccessibility="no" />
          </Pressable>
          {showSpeech ? (
            <Pressable testID="xiaohe-speech" disabled={!onAsk} onPress={onAsk}
              accessibilityRole={onAsk ? 'button' : undefined}
              accessibilityLabel={detail ? `小禾：${bubble} ${detail}` : `小禾：${bubble}`}
              accessibilityHint={onAsk ? '打开问问小禾' : undefined}
              accessibilityLiveRegion="polite"
              style={[styles.bubble, light && styles.lightBubble]}>
              <View pointerEvents="none" style={[styles.bubbleTail, light && styles.lightBubble]} />
              <Text style={[styles.bubbleText, light && styles.lightBubbleText]}>{bubble}</Text>
              {detail ? <Text style={[styles.bubbleText, styles.bubbleDetail, light && styles.lightBubbleText]}>{detail}</Text> : null}
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </>
  );
});

type CampusMotionProps = {
  active: boolean;
  clock: SharedValue<number>;
  mode: Mode;
  occluders: readonly Occluder[];
  reduced: boolean;
  residents: readonly Citizen[];
  running: SharedValue<boolean>;
  /** 下雨时同学打伞。 */
  rain: boolean;
};

function FocusedCampusMotion({ schedule, ...props }: CampusMotionProps & { schedule: ScheduleFocusRefresh }) {
  const [motionActive, setMotionActive] = useState(false);
  const pendingPause = useRef<(() => void) | undefined>(undefined);
  useFocusEffect(useCallback(() => {
    pendingPause.current?.();
    pendingPause.current = undefined;
    const cancelResume = schedule(() => setMotionActive(true));
    return () => {
      cancelResume?.();
      pendingPause.current = afterTabPaint(() => {
        pendingPause.current = undefined;
        setMotionActive(false);
      });
    };
  }, [schedule]));
  useEffect(() => () => { pendingPause.current?.(); }, []);
  return <CampusMotion {...props} active={props.active && motionActive} />;
}

// 切页时只更新动效层。地图底图、楼和手势留在原来的组件树中。
const CampusMotion = memo(function CampusMotionView({ active, clock, mode, occluders, reduced, residents, running, rain }: CampusMotionProps) {
  const ticker = useFrameCallback(info => { clock.value += (info.timeSincePreviousFrame ?? 16) / 1000; }, false);
  useEffect(() => {
    running.value = active && !reduced;
    ticker.setActive(active && !reduced);
    // ticker、running 的引用在组件生命周期内不变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, reduced]);
  return <>
    {CAST.map((item, index) => {
      const resident = residents[index];
      return <Walker key={resident?.id ?? index} kid={resident ? citizenKid(resident.templateKey) : KIDS[item.kid]}
        start={item.start} night={mode === 'night'} scale={BASE} occluders={occluders} active={active}
        reduced={reduced} umbrella={rain ? UMBRELLAS[index % UMBRELLAS.length] : undefined}
        testID={resident ? `walker-resident-${resident.id}` : `walker-${index}`} />;
    })}
    <Cloud active={active} reduced={reduced} />
  </>;
});

function MergeMarker({ building, label, kept = false, light }: { building: Building; label: string; kept?: boolean; light: boolean }) {
  const site = siteOf(building.tile);
  const color = light
    ? (kept ? lightHomeColors.gold : lightHomeColors.success)
    : (kept ? colors.primary : colors.successHigh);
  return (
    <View style={[markerStyles.badge, {
      left: site.footX * BASE - 35, top: site.footY * BASE + 2,
      backgroundColor: light ? lightHomeColors.surface : colors.backgroundDeep,
      borderColor: color,
    }]} testID={`merge-marker-${building.id}`}>
      <Text style={[markerStyles.label, { color }]}>{label}</Text>
    </View>
  );
}

const markerStyles = StyleSheet.create({
  badge: {
    position: 'absolute', zIndex: TOP_Z + 1, width: 70, alignItems: 'center',
    paddingVertical: 2, borderRadius: radius.sm, borderWidth: 1,
  },
  label: { fontSize: typography.caption, fontWeight: '700' },
});

/** 某栋楼当前等级的素材。 */
const artOf = (building: Building) => BUILDING_ART[building.family][Math.min(5, Math.max(1, building.level)) - 1];

/** 楼图片在世界中的位置（含影子、超出楼体的部分）：按楼位宽度把楼种原宽的图片框等比缩放。 */
function spriteRect(building: Building, mode: Mode) {
  return placeBuildingBox(building, artOf(building).box[mode]);
}

function layoutOf(rect: { x: number; y: number; width: number; height: number }) {
  return { left: rect.x * BASE, top: rect.y * BASE, width: rect.width * BASE, height: rect.height * BASE };
}

const Sprite = memo(function CampusSprite({ building, mode, clock, running }: {
  building: Building; mode: Mode; clock: SharedValue<number>; running: SharedValue<boolean>;
}) {
  const art = artOf(building), z = objectZ(siteOf(building.tile).footY);
  const width = widthFor(siteOf(building.tile), building.family, building.level);
  return (
    <>
      <View style={[styles.sprite, layoutOf(spriteRect(building, mode)), { zIndex: z }]} testID={`building-${building.id}`}>
        <Image source={art[mode]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors testID={`building-${building.id}-lv${building.level}`} />
      </View>
      {/* 会动的小部件与楼同层、画在楼之后（层号相同时按渲染顺序在上面） */}
      {art.parts.map((part, index) => (
        <PartView key={index} part={part} rect={placeBuildingBox(building, part.box[mode])} unit={part.unit * width}
          mode={mode} z={z} clock={clock} running={running} />
      ))}
    </>
  );
}, (previous, next) => {
  // 员工与产量更新不影响这栋楼的贴图和动效位置。
  const a = previous.building;
  const b = next.building;
  return previous.mode === next.mode && previous.clock === next.clock && previous.running === next.running &&
    a.id === b.id && a.family === b.family && a.level === b.level && a.tile.x === b.tile.x && a.tile.y === b.tile.y;
});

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

/** 选中的楼（金色）与可合成的楼（绿色呼吸；币不足时灰色）脚下的光圈，画在楼后、地面之上。 */
function Ring({ building, tone, reduced, light }: { building: Building; tone: 'selected' | 'mate' | 'muted'; reduced: boolean; light: boolean }) {
  const site = siteOf(building.tile);
  const width = widthFor(site, building.family, building.level);
  const rx = width * 0.6, ry = rx * 0.34;
  const pulse = useSharedValue(1);
  useEffect(() => {
    if (tone !== 'mate' || reduced) { pulse.value = 1; return; }
    pulse.value = withRepeat(withSequence(withTiming(0.45, { duration: 700 }), withTiming(1, { duration: 700 })), -1, false);
    return () => cancelAnimation(pulse);
  }, [tone, reduced, pulse]);
  const style = useAnimatedStyle(() => ({ opacity: pulse.value }));
  // 白天地面是浅米色，亮色首页换成深金、深绿，才看得清。
  const color = tone === 'selected' ? (light ? lightHomeColors.gold : colors.primary)
    : tone === 'mate' ? (light ? lightHomeColors.success : colors.successHigh) : (light ? lightHomeColors.muted : colors.muted);
  const rect = { x: site.footX - rx - 6, y: site.footY - ry - 6, width: rx * 2 + 12, height: ry * 2 + 12 };
  return (
    <Animated.View pointerEvents="none" style={[styles.sprite, layoutOf(rect), { zIndex: objectZ(site.footY) - 1 }, style]}
      testID={`ring-${tone}-${building.id}`}>
      <Svg width="100%" height="100%" viewBox={`0 0 ${rect.width} ${rect.height}`}>
        <Ellipse cx={rect.width / 2} cy={rect.height / 2} rx={rx} ry={ry} fill={color} fillOpacity={0.22} stroke={color} strokeWidth={8} />
      </Svg>
    </Animated.View>
  );
}

/** 合成时被并掉的楼飞向保留的那栋并缩小消失；拆除时原地下沉淡出。“移除动画”时不画。 */
function Ghost({ building, toward, mode, reduced }: { building: Building; toward?: Building; mode: Mode; reduced: boolean }) {
  const t = useSharedValue(0);
  useEffect(() => {
    if (reduced) return;
    t.value = withTiming(1, { duration: LEAVE_MS, easing: Easing.in(Easing.cubic) });
    return () => cancelAnimation(t);
  }, [reduced, t]);
  const from = siteOf(building.tile);
  const to = toward ? siteOf(toward.tile) : from;
  const dx = (to.footX - from.footX) * BASE, dy = (to.footY - from.footY) * BASE;
  const style = useAnimatedStyle(() => toward ? {
    opacity: 1 - t.value,
    transform: [{ translateX: dx * t.value }, { translateY: dy * t.value }, { scale: 1 - 0.6 * t.value }],
  } : {
    opacity: 1 - t.value,
    transform: [{ translateY: 18 * BASE * t.value }, { scaleY: 1 - 0.5 * t.value }],
  });
  if (reduced) return null;
  return (
    <Animated.View pointerEvents="none" testID={`ghost-${building.id}`}
      style={[styles.sprite, layoutOf(spriteRect(building, mode)), styles.bottomOrigin, { zIndex: objectZ(from.footY) + 1 }, style]}>
      <Image source={artOf(building)[mode]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors />
    </Animated.View>
  );
}

/** 合成后保留的楼：等被并掉的那栋飞到后，换成新等级弹一下并轻振。 */
function Upgrade({ building, mode, reduced }: { building: Building; mode: Mode; reduced: boolean }) {
  const scale = useSharedValue(reduced ? 1 : 0.82);
  useEffect(() => {
    if (reduced) { scale.value = 1; return; }
    scale.value = withDelay(LEAVE_MS - 80, withSpring(1, { damping: 7, stiffness: 220, mass: 0.7 }));
    const timer = setTimeout(() => Vibration.vibrate(16), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [reduced, scale]);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  return (
    <Animated.View style={[styles.sprite, layoutOf(spriteRect(building, mode)), styles.bottomOrigin, { zIndex: objectZ(siteOf(building.tile).footY) }, style]}
      testID={`upgrade-${building.id}`}>
      <Image source={artOf(building)[mode]} style={styles.fill} fadeDuration={0} accessibilityIgnoresInvertColors testID={`building-${building.id}-lv${building.level}`} />
    </Animated.View>
  );
}

/** 合成、拆除动画播完后通知首页（腾出的地块今天还能补建）。 */
function EffectTimer({ effect, reduced, onDone }: { effect: CampusEffect | null; reduced: boolean; onDone: () => void }) {
  useEffect(() => {
    if (!effect) return;
    const timer = setTimeout(onDone, reduced ? 0 : EFFECT_MS);
    return () => clearTimeout(timer);
  }, [effect, reduced, onDone]);
  return null;
}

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
  weatherBadge: { left: spacing.md, top: spacing.md, width: 44, height: 44 },
  lightChrome: { backgroundColor: lightHomeColors.sceneControl, borderColor: lightHomeColors.border },
  gear: { right: spacing.md, top: spacing.md },
  reset: { right: spacing.md, top: spacing.md + 50 },
  albumButton: { right: spacing.md, top: spacing.md + 100 },
  announcementButton: { right: spacing.md, top: spacing.md + 150 },
  unreadDot: {
    position: 'absolute', right: spacing.xs, top: spacing.xs,
    width: 9, height: 9, borderRadius: radius.round, backgroundColor: colors.dangerFill,
  },
  xiaoheRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  mascot: { width: MASCOT_SIZE, height: MASCOT_SIZE, borderRadius: radius.round, borderWidth: 3, borderColor: xiaoheAvatarBorder.dark },
  bubble: {
    backgroundColor: colors.bubble, borderWidth: 1, borderColor: colors.bubbleEdge,
    borderRadius: radius.md + 2, padding: spacing.sm, minHeight: 44,
    flex: 1, justifyContent: 'center', gap: spacing.xs,
  },
  bubbleTail: {
    position: 'absolute', left: -5, top: '50%', marginTop: -4, width: 9, height: 9,
    backgroundColor: colors.bubble, borderColor: colors.bubbleEdge, borderLeftWidth: 1, borderBottomWidth: 1,
    transform: [{ rotate: '45deg' }],
  },
  bubbleText: { color: colors.bubbleInk, fontSize: typography.caption, fontWeight: '600' },
  bubbleDetail: { fontSize: typography.label, fontWeight: '500' },
  lightMascot: { borderColor: xiaoheAvatarBorder.light },
  lightBubble: { backgroundColor: lightHomeColors.sceneBubble, borderColor: lightHomeColors.border },
  lightBubbleText: { color: lightHomeColors.text },
  bottomOrigin: { transformOrigin: 'bottom' },
});
