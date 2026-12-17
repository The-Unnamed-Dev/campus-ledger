// 地图上走动的同学：react-native-svg 画（与矢量版 VK 的侧面 / 正面 / 背面造型一致），
// 四肢各是一层，用 View 变换摆动（只动变换、不重画 SVG）；位置、层次由 walkers.ts 的路线决定。
import { memo, ReactNode, useEffect, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';
import Animated, {
  cancelAnimation, Easing, runOnJS, SharedValue, useAnimatedStyle, useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Ellipse, Path, Rect } from 'react-native-svg';
import { UMBRELLA_GRIP, UmbrellaCanopy, UmbrellaShaft } from './CampusWeather';
import { ROAD_NODES } from './campusRoads';
import {
  depthSteps, Facing, facing as facingOf, Kid, legMs, legTarget, nightColor, Occluder, pauseMs, pickDestination, route, walkerZ,
} from './walkers';

/** 同学图层在本地坐标里的范围（脚底中心为原点；左右对称，朝左时按中心翻转；上方留出雨天的伞）。 */
const BOX = { left: -54, top: -128, width: 108, height: 136 };
const VIEWBOX = `${BOX.left} ${BOX.top} ${BOX.width} ${BOX.height}`;
const STEP_MS = 640;   // 迈一步（两腿各摆一次）的时间
const SKIN = '#ffd9b8', HAND = '#f6c6a0', SHOE = '#2e2d36', OUT = '#7a3f22', FACE = '#3b2a20', BLUSH = '#f49a9a', STRAP = '#c98a1e';

type Palette = Kid & { skin: string; hand: string; shoe: string; out: string; face: string; blush: string; strap: string };
function palette(kid: Kid, night: boolean): Palette {
  const base = { ...kid, skin: SKIN, hand: HAND, shoe: SHOE, out: OUT, face: FACE, blush: BLUSH, strap: STRAP };
  if (!night) return base;
  return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, nightColor(v)])) as Palette;
}

export function CitizenPortrait({ kid }: { kid: Kid }) {
  const c = palette(kid, false);
  return (
    <Svg width="100%" height="100%" viewBox="-25 -89 50 50" accessible={false}>
      <Rect x={-15} y={-48} width={30} height={24} rx={9} fill={c.shirt} stroke={c.out} strokeWidth={2} />
      <FrontFace c={c} />
    </Svg>
  );
}

export interface WalkerProps {
  kid: Kid;
  start: number;
  night: boolean;
  /** 世界层的布局倍数（CampusMap 的 BASE）。 */
  scale: number;
  occluders: readonly Occluder[];
  /** 首页不在前台时停下，省电。 */
  active: boolean;
  /** “移除动画”：同学站着不动。 */
  reduced: boolean;
  /** 雨天打的伞的颜色；不下雨时不传。 */
  umbrella?: string;
  testID?: string;
}

export const Walker = memo(function WalkerView({ kid, start, night, scale, occluders, active, reduced, umbrella, testID }: WalkerProps) {
  const [x0, y0] = ROAD_NODES[start];
  const from = { x: useSharedValue(x0), y: useSharedValue(y0) };
  const to = { x: useSharedValue(x0), y: useSharedValue(y0) };
  const t = useSharedValue(0);
  const phase = useSharedValue(0);
  const amp = useSharedValue(0);
  const [face, setFace] = useState<Facing>('front');
  const [z, setZ] = useState(walkerZ(y0));
  const [moving, setMoving] = useState(false);
  const plan = useRef({ node: start, path: [start] as number[], leg: 0, timers: [] as ReturnType<typeof setTimeout>[] });
  const occ = useRef(occluders);
  occ.current = occluders;

  useEffect(() => {
    if (reduced || !active) return;
    const p = plan.current;
    const later = (fn: () => void, ms: number) => { p.timers.push(setTimeout(fn, ms)); };
    // 走一段直路（靠右走，见 legTarget）；resume 时从当前位置接着走完这一段
    const walk = (resume: boolean) => {
      if (p.path.length < 2) p.path = route(p.node, pickDestination(p.node, Math.random));
      if (p.path.length < 2) { later(() => walk(false), 2000); return; }
      const a = ROAD_NODES[p.path[0]], b = ROAD_NODES[p.path[1]];
      const here: readonly [number, number] =
        [from.x.value + (to.x.value - from.x.value) * t.value, from.y.value + (to.y.value - from.y.value) * t.value];
      const target = resume ? [to.x.value, to.y.value] as const : legTarget(p.path);
      const ms = legMs(here, target);
      from.x.value = here[0]; from.y.value = here[1]; to.x.value = target[0]; to.y.value = target[1]; t.value = 0;
      setFace(facingOf(a, b)); setMoving(true); setZ(walkerZ(here[1]));
      // 只有竖着的路段要随纵深换层（横走时 y 只有靠边的微小变化）
      const steps = a[0] === b[0] ? depthSteps(here, [here[0], target[1]], occ.current) : [];
      for (const step of steps) later(() => setZ(step.z), step.at * ms);
      t.value = withTiming(1, { duration: ms, easing: Easing.linear }, done => { if (done) runOnJS(arrive)(); });
    };
    const arrive = () => {
      p.path.shift();
      p.node = p.path[0];
      if (p.path.length >= 2) { walk(false); return; }
      setMoving(false); setFace('front');
      later(() => walk(false), pauseMs(Math.random));
    };
    walk(p.path.length >= 2 && t.value > 0 && t.value < 1);
    return () => {
      cancelAnimation(t);
      p.timers.forEach(clearTimeout); p.timers = [];
      setMoving(false);
    };
    // 共享值是稳定引用；只在前后台、“移除动画”切换时重启。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, reduced]);

  useEffect(() => {
    if (moving && !reduced) {
      phase.value = 0;
      phase.value = withRepeat(withTiming(1, { duration: STEP_MS, easing: Easing.linear }), -1, false);
      amp.value = withTiming(1, { duration: 160 });
    } else {
      cancelAnimation(phase);
      amp.value = withTiming(0, { duration: 160 });
    }
  }, [moving, reduced, phase, amp]);

  const flip = face === 'left' ? -1 : 1;
  const position = useAnimatedStyle(() => ({
    transform: [
      { translateX: (from.x.value + (to.x.value - from.x.value) * t.value + BOX.left) * scale },
      { translateY: (from.y.value + (to.y.value - from.y.value) * t.value + BOX.top) * scale },
      { scaleX: flip },
    ],
  }));
  const c = palette(kid, night);
  const umb = umbrella && night ? nightColor(umbrella) : umbrella;
  const size = { width: BOX.width * scale, height: BOX.height * scale };
  return (
    <Animated.View style={[styles.walker, size, { zIndex: z }, position]} pointerEvents="none" testID={testID}>
      <Layer><Ellipse cx={0} cy={1} rx={15} ry={4.5} fill="#3c2814" opacity={night ? 0.12 : 0.2} /></Layer>
      <Bob phase={phase} amp={amp} scale={scale}>
        {face === 'left' || face === 'right'
          ? <Side c={c} umbrella={umb} phase={phase} amp={amp} scale={scale} />
          : <Front c={c} umbrella={umb} back={face === 'back'} phase={phase} amp={amp} scale={scale} />}
      </Bob>
    </Animated.View>
  );
});

function Layer({ children, style, testID }: { children: ReactNode; style?: object; testID?: string }) {
  return (
    <Animated.View style={[StyleSheet.absoluteFill, style]} testID={testID}>
      <Svg width="100%" height="100%" viewBox={VIEWBOX}>{children}</Svg>
    </Animated.View>
  );
}

type Motion = { phase: SharedValue<number>; amp: SharedValue<number>; scale: number };

/** 走路时身体上下起伏（每步一次）。 */
function Bob({ phase, amp, scale, children }: Motion & { children: ReactNode }) {
  const style = useAnimatedStyle(() => ({
    transform: [{ translateY: -1.25 * (1 - Math.cos(4 * Math.PI * phase.value)) * amp.value * scale }],
  }));
  return <Animated.View style={[StyleSheet.absoluteFill, style]}>{children}</Animated.View>;
}

/** 绕 (px, py)（本地坐标）摆动 ±deg 度；sign 决定与另一侧反相。 */
function Swing({ px, py, deg, sign, phase, amp, scale, children }: Motion & { px: number; py: number; deg: number; sign: 1 | -1; children: ReactNode }) {
  const style = useAnimatedStyle(() => ({
    transform: [{ rotate: `${sign * deg * Math.cos(2 * Math.PI * phase.value) * amp.value}deg` }],
  }));
  return <Layer style={[{ transformOrigin: [(px - BOX.left) * scale, (py - BOX.top) * scale, 0] }, style]}>{children}</Layer>;
}

/** 正面 / 背面走：两腿轮流抬起、两手轮流前后（缩短），half 为 0 或 0.5 表示哪一侧先动。 */
function Lift({ half, phase, amp, scale, children }: Motion & { half: number; children: ReactNode }) {
  const style = useAnimatedStyle(() => {
    const p = (phase.value + half) % 1;
    return { transform: [{ translateY: (p < 0.5 ? -4 * Math.sin(2 * Math.PI * p) : 0) * amp.value * scale }] };
  });
  return <Layer style={style}>{children}</Layer>;
}
function Pump({ half, px, phase, amp, scale, children }: Motion & { half: number; px: number; children: ReactNode }) {
  const style = useAnimatedStyle(() => {
    const p = (phase.value + half) % 1;
    return { transform: [{ scaleY: 1 - (p < 0.5 ? 0.18 * Math.sin(2 * Math.PI * p) : 0) * amp.value }] };
  });
  return <Layer style={[{ transformOrigin: [(px - BOX.left) * scale, (-45 - BOX.top) * scale, 0] }, style]}>{children}</Layer>;
}

/** 打伞时握伞的那只手臂：肩 → （肘）→ 手，袖子用两层描边线画，手压在伞柄上。 */
function HoldArm({ c, from }: { c: Palette; from: string }) {
  return (
    <>
      <Path d={from} stroke={c.out} strokeWidth={9} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path d={from} stroke={c.shirt} strokeWidth={5} fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </>
  );
}
function GripHand({ c, pose }: { c: Palette; pose: keyof typeof UMBRELLA_GRIP }) {
  const g = UMBRELLA_GRIP[pose];
  return <Circle cx={g.x} cy={g.y} r={3.8} fill={c.hand} stroke={c.out} strokeWidth={1.5} />;
}
const FRONT_HOLD = `M12.5 -42L17 -31L${UMBRELLA_GRIP.front.x} ${UMBRELLA_GRIP.front.y}`;
const SIDE_HOLD = `M0 -42L${UMBRELLA_GRIP.side.x} ${UMBRELLA_GRIP.side.y}`;

type Dress = Motion & { c: Palette; umbrella?: string };

/** 侧面（朝右；朝左时整体水平翻转）。打伞时近侧手前伸握伞，伞柄在头后面。 */
function Side({ c, umbrella, ...m }: Dress) {
  const arm = (fill: string) => (
    <>
      <Rect x={-3.5} y={-45} width={7} height={19} rx={3.5} fill={fill} stroke={c.out} strokeWidth={2} />
      <Circle cx={0} cy={-24.5} r={3.6} fill={c.hand} stroke={c.out} strokeWidth={1.5} />
    </>
  );
  const leg = (fill: string) => (
    <>
      <Rect x={-3.5} y={-21} width={7} height={17} rx={3} fill={fill} />
      <Path d="M-4.5 -6h8.5a3.6 3.6 0 0 1 0 7.2h-8.5z" fill={c.shoe} />
    </>
  );
  return (
    <>
      {umbrella ? <Layer testID="rain-umbrella"><UmbrellaCanopy color={umbrella} pose="side" /></Layer> : null}
      <Swing {...m} px={0} py={-45} deg={24} sign={-1}>{arm(c.shirtD)}</Swing>
      <Swing {...m} px={1.55} py={-21} deg={28} sign={1}>{leg(c.pantsD)}</Swing>
      <Swing {...m} px={1.55} py={-21} deg={28} sign={-1}>{leg(c.pants)}</Swing>
      <Layer>
        <Rect x={-19} y={-45} width={10} height={21} rx={4} fill={c.bag} stroke={c.out} strokeWidth={2} />
        <Rect x={-11} y={-48} width={22} height={29} rx={8} fill={c.shirt} stroke={c.out} strokeWidth={2.5} />
        <Path d="M-8 -46L-5 -23" stroke={c.strap} strokeWidth={3} strokeLinecap="round" />
        {umbrella ? <UmbrellaShaft pose="side" /> : null}
        <Circle cx={1} cy={-64} r={17} fill={c.skin} stroke={c.out} strokeWidth={2.5} />
        <Path d="M18.6 -67Q18 -81 3 -82.5Q-13 -84 -17 -69Q-19 -56 -11 -48.5Q-6 -52 -5 -58Q-3 -66 5 -70Q12 -72 18.6 -67Z" fill={c.hair} />
        <Ellipse cx={-2} cy={-59} rx={2.6} ry={3.4} fill={c.hand} />
        <Ellipse cx={10.5} cy={-63} rx={2.1} ry={2.7} fill={c.face} />
        <Ellipse cx={9} cy={-56.5} rx={3.4} ry={2} fill={c.blush} opacity={0.6} />
        {umbrella ? <><HoldArm c={c} from={SIDE_HOLD} /><GripHand c={c} pose="side" /></> : null}
      </Layer>
      {umbrella ? null : <Swing {...m} px={0} py={-45} deg={24} sign={1}>{arm(c.shirt)}</Swing>}
    </>
  );
}

/** 正面（往下走、停下时）与背面（往上走）。打伞时画面右侧那只手抬到身侧握伞，伞柄贴着脸侧、在头后面。 */
function Front({ c, back, umbrella, ...m }: Dress & { back: boolean }) {
  const leg = (x: number) => (
    <>
      <Rect x={x} y={-21} width={7} height={17} rx={3} fill={c.pants} />
      <Rect x={x - 1} y={-6} width={9} height={7} rx={3.5} fill={c.shoe} />
    </>
  );
  const arm = (x: number) => (
    <>
      <Rect x={x} y={-45} width={7} height={19} rx={3.5} fill={c.shirt} stroke={c.out} strokeWidth={2} />
      <Circle cx={x + 3.5} cy={-24.5} r={3.6} fill={c.hand} stroke={c.out} strokeWidth={1.5} />
    </>
  );
  return (
    <>
      {umbrella ? <Layer testID="rain-umbrella"><UmbrellaCanopy color={umbrella} pose="front" /></Layer> : null}
      <Lift {...m} half={0}>{leg(-8)}</Lift>
      <Lift {...m} half={0.5}>{leg(1)}</Lift>
      <Pump {...m} half={0.5} px={-14}>{arm(-17.5)}</Pump>
      {umbrella ? null : <Pump {...m} half={0} px={14}>{arm(10.5)}</Pump>}
      <Layer>
        <Rect x={-12} y={-48} width={24} height={29} rx={8} fill={c.shirt} stroke={c.out} strokeWidth={2.5} />
        {back ? (
          <>
            <Rect x={-10} y={-46} width={20} height={23} rx={5} fill={c.bag} stroke={c.out} strokeWidth={2} />
            <Rect x={-10} y={-46} width={20} height={8} rx={4} fill="#000" opacity={0.12} />
            {umbrella ? <UmbrellaShaft pose="front" /> : null}
            <Ellipse cx={-17.5} cy={-61} rx={3} ry={4} fill={c.hand} stroke={c.out} strokeWidth={1.5} />
            <Ellipse cx={17.5} cy={-61} rx={3} ry={4} fill={c.hand} stroke={c.out} strokeWidth={1.5} />
            <Circle cx={0} cy={-64} r={18} fill={c.hair} stroke={c.out} strokeWidth={2.5} />
            <Path d="M-4 -80q5 3 2 8" stroke="#555" strokeWidth={2} fill="none" strokeLinecap="round" opacity={0.6} />
          </>
        ) : (
          <>
            <Path d="M-8 -47V-31M8 -47V-31" stroke={c.bag} strokeWidth={3} strokeLinecap="round" />
            {umbrella ? <UmbrellaShaft pose="front" /> : null}
            <FrontFace c={c} />
          </>
        )}
        {umbrella ? <><HoldArm c={c} from={FRONT_HOLD} /><GripHand c={c} pose="front" /></> : null}
      </Layer>
    </>
  );
}

function FrontFace({ c }: { c: Palette }) {
  return (
    <>
      <Circle cx={0} cy={-64} r={18} fill={c.skin} stroke={c.out} strokeWidth={2.5} />
      <Path d="M-18 -63Q-19 -84 0 -84Q19 -84 18 -63Q12 -73 3 -71Q-2 -76 -8 -70Q-13 -69 -18 -63Z" fill={c.hair} />
      <Ellipse cx={-6.5} cy={-61} rx={2.1} ry={2.7} fill={c.face} />
      <Ellipse cx={6.5} cy={-61} rx={2.1} ry={2.7} fill={c.face} />
      <Ellipse cx={-10} cy={-55} rx={3.2} ry={1.9} fill={c.blush} opacity={0.6} />
      <Ellipse cx={10} cy={-55} rx={3.2} ry={1.9} fill={c.blush} opacity={0.6} />
    </>
  );
}

const styles = StyleSheet.create({
  walker: { position: 'absolute', left: 0, top: 0 },
});
