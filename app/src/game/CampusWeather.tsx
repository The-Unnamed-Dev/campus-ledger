// 校园地图的天气画面（#180）。三层：
// - WeatherGround：地面上的水洼、涟漪、路灯倒影，在世界层里、压在楼和人下面；
// - WeatherAir：飘过的云影、蝴蝶、萤火虫，在世界层最上面；
// - WeatherScreen：整屏色调、光束、雨丝、落叶，贴在屏幕上，不随镜头缩放。
// 全部按地图共用的时钟 clock 动：首页不在前台或“移除动画”时时钟不走，画面停在当下（静态画面）。
// 能用 View 画的都用 View（Android 上每个 SVG 都会先画成一张位图），只有雨丝、蝴蝶、落叶用 SVG。
import { memo, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { SharedValue, useAnimatedStyle } from 'react-native-reanimated';
import Svg, { Ellipse, G, Path, Rect } from 'react-native-svg';
import { WORLD } from './campusLayout';
import {
  blinkAt, BUTTERFLIES, CLOUD_SHADES, cycle, FIREFLIES, FIREFLY_GROUPS, FIREFLY_MOTION, Flier, isRain, LAMP_FEET, LEAVES, loopAt,
  pingPong, PUDDLES, RAIN_SHEETS, rainPath, RainSheet, Ripple, rippleAt, RIPPLES, WeatherLook,
} from './campusWeatherScene';

type Clock = { clock: SharedValue<number> };

/** 与世界层同大的透明容器（scale 为世界像素 → 布局点）。 */
const worldBox = (scale: number) => ({ position: 'absolute' as const, left: 0, top: 0, width: WORLD.width * scale, height: WORLD.height * scale });

/** 世界层里的椭圆：先画圆再纵向压扁（View 的圆角在长方形上会变成胶囊）。 */
function ellipse(x: number, y: number, rx: number, ry: number, scale: number) {
  return {
    position: 'absolute' as const, left: (x - rx) * scale, top: (y - rx) * scale,
    width: rx * 2 * scale, height: rx * 2 * scale, borderRadius: rx * scale,
    transform: [{ scaleY: ry / rx }],
  };
}

const NIGHT_PUDDLE = { fill: '#33406e', hi: '#a9bcf0', opacity: 0.42, ring: '#c8d6ff' };
const DAY_PUDDLE = { fill: '#9fb4c4', hi: '#f4fbff', opacity: 0.5, ring: '#ffffff' };

/** 地面层：雨天的水洼与涟漪，夜雨再加路灯倒影。其余天气不画。 */
export const WeatherGround = memo(function WeatherGroundLayer({ look, clock, scale, zIndex }: Clock & {
  look: WeatherLook; scale: number; zIndex: number;
}) {
  if (!isRain(look)) return null;
  const night = look === 'nightRain';
  const tone = night ? NIGHT_PUDDLE : DAY_PUDDLE;
  return (
    <View pointerEvents="none" style={[worldBox(scale), { zIndex }]} testID={`weather-ground-${look}`}>
      {PUDDLES.map((p, i) => (
        <View key={i} style={[worldBox(scale), { opacity: tone.opacity }]} testID="weather-puddle">
          <View style={[ellipse(p.x, p.y, p.rx, p.ry, scale), { backgroundColor: tone.fill }]} />
          <View style={[ellipse(p.x + p.rx * 0.5, p.y + p.ry * 0.3, p.rx * 0.55, p.ry * 0.7, scale), { backgroundColor: tone.fill }]} />
          {/* 水面反光：只描上沿的一段弧 */}
          <View style={[ellipse(p.x - p.rx * 0.15, p.y + p.ry * 0.1, p.rx * 0.6, p.ry * 0.55, scale),
            styles.glint, { borderTopWidth: 6 * scale, borderTopColor: tone.hi }]} />
        </View>
      ))}
      {RIPPLES.map((r, i) => <RippleRing key={i} ripple={r} color={tone.ring} clock={clock} scale={scale} />)}
      {night ? LAMP_FEET.map(([x, y], i) => <LampReflection key={i} x={x} y={y} index={i} clock={clock} scale={scale} />) : null}
    </View>
  );
});

function RippleRing({ ripple, color, clock, scale }: Clock & { ripple: Ripple; color: string; scale: number }) {
  const { period, delay } = ripple;
  const style = useAnimatedStyle(() => {
    const m = rippleAt(cycle(clock.value, period, delay));
    return { opacity: m.opacity, transform: [{ scaleX: m.scale }, { scaleY: m.scale * 0.38 }] };
  });
  const { r } = ripple;
  return (
    <Animated.View testID="weather-ripple" style={[styles.abs, {
      left: (ripple.x - r) * scale, top: (ripple.y - r) * scale, width: r * 2 * scale, height: r * 2 * scale,
      borderRadius: r * scale, borderWidth: 5 * scale, borderColor: color,
    }, style]} />
  );
}

/** 夜雨：路灯在湿地面上拖出一道暖色倒影，轻轻起伏。 */
function LampReflection({ x, y, index, clock, scale }: Clock & { x: number; y: number; index: number; scale: number }) {
  const style = useAnimatedStyle(() => {
    const u = pingPong(cycle(clock.value, 5.2, index * 0.7));
    return { opacity: 0.55 + 0.3 * u, transform: [{ scaleY: 0.92 + 0.14 * u }] };
  });
  return (
    <Animated.View testID="weather-reflection" style={[styles.reflection, { left: (x - 34) * scale, top: (y + 8) * scale, width: 68 * scale, height: 124 * scale }, style]}>
      <View style={[ellipse(34, 62, 18, 62, scale), styles.lampStreak]} />
      <View style={[ellipse(34, 38, 34, 12, scale), styles.lampPool]} />
    </Animated.View>
  );
}

/** 空中层：多云、阴、雨天的云影；晴天的蝴蝶；夜晴的萤火虫。 */
export const WeatherAir = memo(function WeatherAirLayer({ look, clock, scale, zIndex }: Clock & {
  look: WeatherLook; scale: number; zIndex: number;
}) {
  const clouds = look === 'cloudy' || isRain(look);
  if (!clouds && look !== 'sunny' && look !== 'night') return null;
  const night = look === 'nightRain';
  return (
    <View pointerEvents="none" style={[worldBox(scale), { zIndex }]} testID={`weather-air-${look}`}>
      {clouds ? CLOUD_SHADES.map((c, i) => <CloudShade key={i} {...c} color={night ? '#05081e' : '#1d2440'} clock={clock} scale={scale} />) : null}
      {look === 'sunny' ? BUTTERFLIES.map((b, i) => <Butterfly key={i} flier={b} clock={clock} scale={scale} />) : null}
      {look === 'night' ? Array.from({ length: FIREFLY_GROUPS }, (_, g) => (
        <FireflyGroup key={g} group={g} motion={FIREFLY_MOTION[g]} clock={clock} scale={scale} />
      )) : null}
    </View>
  );
});

function CloudShade({ y, opacity, period, delay, color, clock, scale }: Clock & {
  y: number; opacity: number; period: number; delay: number; color: string; scale: number;
}) {
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: (-1300 + (WORLD.width + 1600) * cycle(clock.value, period, delay)) * scale }],
  }));
  return (
    <Animated.View testID="weather-cloud" style={[worldBox(scale), style]}>
      <View style={[ellipse(500, y, 520, 210, scale), { backgroundColor: color, opacity }]} />
      <View style={[ellipse(860, y + 90, 380, 160, scale), { backgroundColor: color, opacity: opacity * 0.8 }]} />
      <View style={[ellipse(240, y + 120, 300, 130, scale), { backgroundColor: color, opacity: opacity * 0.7 }]} />
    </Animated.View>
  );
}

const WING = { width: 22, height: 28 };
function Butterfly({ flier, clock, scale }: Clock & { flier: Flier; scale: number }) {
  const { points, period, delay } = flier;
  const fly = useAnimatedStyle(() => {
    const at = loopAt(points, cycle(clock.value, period, delay));
    return { transform: [{ translateX: (at.x - WING.width) * scale }, { translateY: (at.y - WING.height / 2) * scale }] };
  });
  // 翅膀 0.22 秒一合一张
  const flap = useAnimatedStyle(() => ({ transform: [{ scaleX: 1 - 0.75 * pingPong(cycle(clock.value, 0.44, delay)) }] }));
  const [front, back] = flier.colors;
  const wing = (side: -1 | 1) => (
    <Svg width="100%" height="100%" viewBox={`${side < 0 ? -21 : 0} -13 21 26`}>
      <Ellipse cx={side * 9} cy={-4} rx={10} ry={8} fill={front} stroke="#2e2d36" strokeWidth={2} />
      <Ellipse cx={side * 6.5} cy={6.5} rx={6.5} ry={5} fill={back} stroke="#2e2d36" strokeWidth={2} />
    </Svg>
  );
  const box = { width: WING.width * scale, height: WING.height * scale };
  return (
    <Animated.View testID="weather-butterfly" style={[styles.origin, { width: box.width * 2, height: box.height }, fly]}>
      <Animated.View style={[styles.wingLeft, box, flap]}>{wing(-1)}</Animated.View>
      <Animated.View style={[styles.wingRight, box, { left: box.width }, flap]}>{wing(1)}</Animated.View>
      <View style={[styles.butterflyBody, { left: box.width - 2 * scale, top: 3 * scale, width: 4 * scale, height: 20 * scale, borderRadius: 2 * scale }]} />
      {/* 地上的小影子 */}
      <View style={[ellipse(WING.width, WING.height + 44, 9, 3, scale), styles.butterflyShadow]} />
    </Animated.View>
  );
}

/** 一群萤火虫：一起绕小圈飘、一起忽明忽暗。 */
function FireflyGroup({ group, motion, clock, scale }: Clock & { group: number; motion: Flier; scale: number }) {
  const members = useMemo(() => FIREFLIES.filter(f => f.group === group), [group]);
  const { points, period, delay } = motion;
  const style = useAnimatedStyle(() => {
    const at = loopAt(points, cycle(clock.value, period, delay));
    return {
      opacity: blinkAt(cycle(clock.value, 2.2 + 0.2 * group, group * 0.37)),
      transform: [{ translateX: at.x * scale }, { translateY: at.y * scale }],
    };
  });
  return (
    <Animated.View style={[worldBox(scale), style]} testID="weather-firefly-group">
      {members.map((f, i) => (
        <View key={i} testID="weather-firefly" style={[styles.firefly, {
          left: (f.x - 16) * scale, top: (f.y - 16) * scale, width: 32 * scale, height: 32 * scale, borderRadius: 16 * scale,
        }]} />
      ))}
    </Animated.View>
  );
}

// ---- 屏幕层 ----

const TINT: Record<WeatherLook, string[]> = {
  sunny: ['radial-gradient(farthest-corner at 0% 0%, rgba(255, 242, 184, 0.7) 0%, rgba(255, 226, 138, 0.22) 50%, rgba(255, 209, 102, 0) 100%)'],
  cloudy: ['linear-gradient(to bottom, rgba(125, 135, 152, 0.3), rgba(125, 135, 152, 0.14))'],
  rain: ['linear-gradient(to bottom, rgba(52, 70, 95, 0.42), rgba(52, 70, 95, 0.22))'],
  night: [
    'radial-gradient(farthest-corner at 100% 0%, rgba(207, 224, 255, 0.34) 0%, rgba(159, 184, 255, 0.1) 50%, rgba(159, 184, 255, 0) 100%)',
    'radial-gradient(ellipse at 50% 50%, rgba(7, 10, 34, 0) 58%, rgba(7, 10, 34, 0.45) 106%)',
  ],
  nightRain: [
    'linear-gradient(to bottom, rgba(11, 16, 48, 0.38), rgba(11, 16, 48, 0.18))',
    'radial-gradient(ellipse at 50% 50%, rgba(7, 10, 34, 0) 58%, rgba(7, 10, 34, 0.45) 106%)',
  ],
};

/** 屏幕层：色调；晴天光束；雨天雨丝；多云、阴天落叶。宽高为地图视口大小。 */
export const WeatherScreen = memo(function WeatherScreenLayer({ look, clock, width, height }: Clock & {
  look: WeatherLook; width: number; height: number;
}) {
  const night = look === 'nightRain';
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.clip]} testID={`weather-screen-${look}`}>
      {TINT[look].map((image, i) => <View key={i} style={[StyleSheet.absoluteFill, { backgroundImage: image }]} testID="weather-tint" />)}
      {look === 'sunny' ? [[-40, 70, 0], [40, 46, 2.5], [130, 90, 5]].map(([x, w, d]) => (
        <Beam key={x} x={x} width={w} delay={d} height={height} clock={clock} />
      )) : null}
      {isRain(look) ? <>
        <RainLayer sheet={RAIN_SHEETS.far} opacity={night ? 0.18 : 0.35} color={night ? '#b4c6f5' : '#ffffff'} width={width} height={height} clock={clock} />
        <RainLayer sheet={RAIN_SHEETS.near} opacity={night ? 0.3 : 0.6} color={night ? '#b4c6f5' : '#ffffff'} width={width} height={height} clock={clock} />
      </> : null}
      {look === 'cloudy' ? LEAVES.map((leaf, i) => <Leaf key={i} {...leaf} width={width} height={height} clock={clock} />) : null}
    </View>
  );
});

/** 一道斜光束：从屏幕顶上斜着照下来，7 秒一明一暗。 */
function Beam({ x, width, delay, height, clock }: Clock & { x: number; width: number; delay: number; height: number }) {
  const slant = 230;   // 上下两端的横向错开
  const style = useAnimatedStyle(() => ({ opacity: 0.5 * (0.35 + 0.45 * pingPong(cycle(clock.value, 14, delay))) }));
  const h = height + 60;
  return (
    <Animated.View testID="weather-beam" style={[styles.beam, {
      left: x + slant / 2, width: width + 30, height: h,
      transform: [{ skewX: `${Math.atan(slant / h) * 180 / Math.PI}deg` }],
    }, style]} />
  );
}

/** 一层雨丝：一大张铺满的斜线，每圈往左下平移一格，接缝处不跳。 */
function RainLayer({ sheet, opacity, color, width, height, clock }: Clock & {
  sheet: RainSheet; opacity: number; color: string; width: number; height: number;
}) {
  const d = useMemo(() => rainPath(sheet, width, height), [sheet, width, height]);
  const { w, h, period } = sheet;
  const style = useAnimatedStyle(() => {
    const p = cycle(clock.value, period, 0);
    return { transform: [{ translateX: -w * p }, { translateY: h * p }] };
  });
  return (
    <Animated.View testID="weather-rain" style={[styles.origin, { top: -h, width: width + w, height: height + h, opacity }, style]}>
      <Svg width="100%" height="100%" viewBox={`0 ${-h} ${width + w} ${height + h}`}>
        <Path d={d} stroke={color} strokeWidth={sheet.stroke} strokeLinecap="round" />
      </Svg>
    </Animated.View>
  );
}

/** 被风吹过屏幕的一片落叶，边飘边转。 */
function Leaf({ y, dip, period, delay, color, width, height, clock }: Clock & {
  y: number; dip: number; period: number; delay: number; color: string; width: number; height: number;
}) {
  const y0 = y * height;
  const style = useAnimatedStyle(() => {
    const p = cycle(clock.value, period, delay);
    const half = p < 0.5 ? p * 2 : (p - 0.5) * 2;
    const dy = p < 0.5 ? dip * half : dip + (10 - dip) * half;
    return {
      transform: [
        { translateX: -30 + (width + 60) * p }, { translateY: y0 + dy },
        { rotate: `${360 * cycle(clock.value, 1.6, delay)}deg` },
      ],
    };
  });
  return (
    <Animated.View testID="weather-leaf" style={[styles.leaf, style]}>
      <Svg width="100%" height="100%" viewBox="-8 -8 16 16">
        <Path d="M0 -6Q7 0 0 6Q-7 0 0 -6Z" fill={color} stroke="#3d5a1e" strokeWidth={1} />
      </Svg>
    </Animated.View>
  );
}

/** 雨天同学打的伞（画在身体后面：伞柄被身体挡住，伞面罩在头顶）。坐标与 Walker 本地坐标一致（脚底中心为原点）。 */
/** 打伞的手在同学本地坐标里的位置与伞的倾角（度，负值往左倾）：正面 / 背面用身侧那只手，侧面用前伸的近侧手。 */
export const UMBRELLA_GRIP = {
  front: { x: 20, y: -38, tilt: -8 },
  side: { x: 22, y: -40, tilt: -8 },
} as const;
export type UmbrellaPose = keyof typeof UMBRELLA_GRIP;

function gripTransform(pose: UmbrellaPose) {
  const g = UMBRELLA_GRIP[pose];
  return `translate(${g.x} ${g.y}) rotate(${g.tilt})`;
}

/** 伞面（画在同学身后，头压在伞沿上）。造型以握伞的手为原点，伞柄竖直向上。 */
export function UmbrellaCanopy({ color, pose }: { color: string; pose: UmbrellaPose }) {
  return (
    <G transform={gripTransform(pose)}>
      <Path d="M-36 -39Q-34 -75 0 -77Q34 -75 36 -39Q28 -46 19 -39Q9 -46 0 -39Q-9 -46 -19 -39Q-28 -46 -36 -39Z"
        fill={color} stroke="#2e2d36" strokeWidth={2.5} strokeLinejoin="round" />
      <Path d="M0 -77Q-13 -63 -19 -39M0 -77Q13 -63 19 -39" stroke="#2e2d36" strokeWidth={1.6} fill="none" opacity={0.45} />
      <Path d="M-25 -57Q-17 -69 -5 -72" stroke="#fff" strokeWidth={3} fill="none" strokeLinecap="round" opacity={0.45} />
      <Rect x={-3.5} y={-83.5} width={7} height={7} rx={3.5} fill="#3b3a44" />
    </G>
  );
}

/** 伞柄与弯钩（画在身体前、头后面，从手里伸到伞沿）。 */
export function UmbrellaShaft({ pose }: { pose: UmbrellaPose }) {
  return (
    <G transform={gripTransform(pose)}>
      <Path d="M0 9V-41" stroke="#3b3a44" strokeWidth={3} strokeLinecap="round" />
      <Path d="M0 9q0 6 -5 6" stroke="#3b3a44" strokeWidth={3} fill="none" strokeLinecap="round" />
    </G>
  );
}

const styles = StyleSheet.create({
  abs: { position: 'absolute' },
  glint: { borderColor: 'transparent', opacity: 0.8 },
  reflection: { position: 'absolute', transformOrigin: 'top' },
  lampStreak: { backgroundImage: 'linear-gradient(to bottom, rgba(255, 217, 149, 0.75), rgba(255, 190, 115, 0))' },
  lampPool: { backgroundColor: '#ffd995', opacity: 0.35 },
  butterflyBody: { position: 'absolute', backgroundColor: '#2e2d36' },
  butterflyShadow: { backgroundColor: '#3c2814', opacity: 0.14 },
  firefly: {
    position: 'absolute',
    backgroundImage: 'radial-gradient(circle, rgba(251, 255, 194, 1) 0%, rgba(251, 255, 194, 1) 22%, rgba(233, 255, 138, 0.9) 24%, rgba(200, 242, 90, 0.45) 45%, rgba(159, 224, 58, 0) 100%)',
  },
  beam: {
    position: 'absolute', top: -20,
    backgroundImage: 'linear-gradient(to right, rgba(255, 251, 224, 0), rgba(255, 251, 224, 0.55), rgba(255, 251, 224, 0))',
  },
  origin: { position: 'absolute', left: 0, top: 0 },
  wingLeft: { position: 'absolute', left: 0, top: 0, transformOrigin: 'right' },
  wingRight: { position: 'absolute', top: 0, transformOrigin: 'left' },
  clip: { overflow: 'hidden' },
  leaf: { position: 'absolute', left: 0, top: 0, width: 14, height: 14 },
});
