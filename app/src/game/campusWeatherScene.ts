// 校园地图的天气画面（#180）：服务端预算天气 × 首页亮暗外观 → 五种画面，以及各画面里东西摆在哪、怎么动。
// 只决定画面，不影响天气规则和产量。摆放用固定种子，每次打开一样；数值与 .document-work/game-assets/weather-trial/ 样张一致。
import type { CampusWeather } from './campus';
import { CORE, WORLD } from './campusLayout';
import { GLOW, Mode, OBSTACLES } from './campusArt';
import { ROAD_EDGES, ROAD_NODES } from './campusRoads';

/** 白天：晴、多云·阴、雨；夜晚：晴（多云、阴同此）、雨。 */
export type WeatherLook = 'sunny' | 'cloudy' | 'rain' | 'night' | 'nightRain';

export function weatherLook(kind: CampusWeather, mode: Mode): WeatherLook {
  if (mode === 'night') return kind === 'rainy' ? 'nightRain' : 'night';
  return kind === 'sunny' ? 'sunny' : kind === 'rainy' ? 'rain' : 'cloudy';
}

export const isRain = (look: WeatherLook) => look === 'rain' || look === 'nightRain';

/** 可复现的随机数（Park–Miller）。 */
function seeded(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}
const round1 = (v: number) => Math.round(v * 10) / 10;

/** 外接框（中心 x, y，半宽 rx，半高 ry）不碰地块、花园、草地和广场花坛，即落在路面或广场铺地上。 */
export function onPavement(x: number, y: number, rx: number, ry: number, margin = 10) {
  return x - rx > 0 && x + rx < WORLD.width && y - ry > 0 && y + ry < WORLD.height &&
    !OBSTACLES.some(o => x + rx > o.x - margin && x - rx < o.x + o.width + margin && y + ry > o.y - margin && y - ry < o.y + o.height + margin);
}

type Rand = () => number;
/** 路上随机一点：side 为离路中线的最大偏移。 */
function roadPoint(rand: Rand, side: number): [number, number] {
  const [a, b] = ROAD_EDGES[Math.floor(rand() * ROAD_EDGES.length)].map(i => ROAD_NODES[i]);
  const t = 0.1 + rand() * 0.8, off = (rand() - 0.5) * 2 * side;
  const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
  return a[1] === b[1] ? [x, y + off] : [x + off, y];
}
/** 中心广场铺地上随机一点（花坛四周）。 */
function plazaPoint(rand: Rand): [number, number] {
  const angle = rand() * Math.PI * 2, r = 0.45 + rand() * 0.45;
  return [CORE.plaza.x + Math.cos(angle) * 230 * r, CORE.plaza.y + Math.sin(angle) * 150 * r];
}
function spot(pick: () => [number, number], rx: number, ry: number) {
  for (let k = 0; k < 200; k++) {
    const [x, y] = pick();
    if (onPavement(x, y, rx, ry)) return [x, y] as const;
  }
  return null;
}

export interface Puddle { x: number; y: number; rx: number; ry: number }
/** 雨天路面的水洼：前 6 个在广场，其余在路上。 */
export const PUDDLES: readonly Puddle[] = (() => {
  const rand = seeded(20261217);
  const list: Puddle[] = [];
  for (let i = 0; i < 22; i++) {
    const rx = 30 + rand() * 36, ry = rx * (0.28 + rand() * 0.1);
    const at = spot(i < 6 ? () => plazaPoint(rand) : () => roadPoint(rand, 16), rx * 1.55, ry * 1.3);
    if (at) list.push({ x: round1(at[0]), y: round1(at[1]), rx: round1(rx), ry: round1(ry) });
  }
  return list;
})();

export interface Ripple { x: number; y: number; r: number; period: number; delay: number }
/** 雨点在地上溅起的涟漪。 */
export const RIPPLES: readonly Ripple[] = (() => {
  const rand = seeded(17121226);
  const list: Ripple[] = [];
  for (let i = 0; i < 72; i++) {
    const r = 16 + rand() * 10;
    const at = spot(i < 14 ? () => plazaPoint(rand) : () => roadPoint(rand, 30), r, r * 0.4);
    if (at) list.push({ x: round1(at[0]), y: round1(at[1]), r: round1(r), period: round1(2 + rand()), delay: round1(rand() * 3) });
  }
  return list;
})();

/** 路灯灯杆脚底（灯头光晕中心往下 112）；GLOW 最后两个是南门门柱灯，不在路边。 */
export const LAMP_FEET: readonly (readonly [number, number])[] = GLOW.centers.slice(0, 10).map(([x, y]) => [x, y + 112] as const);

export interface Flier { points: readonly (readonly [number, number])[]; period: number; delay: number; colors: readonly [string, string] }
/** 晴天花园里的蝴蝶：每只在一处花丛上空绕 4 个点飞一圈。 */
export const BUTTERFLIES: readonly Flier[] = (() => {
  const rand = seeded(5150);
  const spots = [[990, 1030, 120], [1095, 1470, 150], [1650, 1020, 130], [960, 660, 110], [1300, 1760, 80], [920, 2090, 100]];
  const palettes = [['#f6a6c1', '#e8738a'], ['#ffe27a', '#f2b33d'], ['#ffffff', '#c9d3f0'], ['#b9e3ff', '#5c8fd6']] as const;
  return spots.map(([cx, cy, r], i) => {
    const period = round1(9 + rand() * 6);
    return {
      points: [0, 1, 2, 3].map(() => [round1(cx + (rand() - 0.5) * 2 * r), round1(cy - 40 + (rand() - 0.5) * r)] as const),
      period, delay: round1(rand() * period), colors: palettes[i % palettes.length],
    };
  });
})();

/** 萤火虫出没处：7 个花园、广场花坛、南面两块草地、北面长草地。 */
const FIREFLY_ZONES = [
  { x: 855, y: 545, w: 282, h: 252 }, { x: 1505, y: 545, w: 300, h: 255 }, { x: 850, y: 875, w: 285, h: 322 },
  { x: 1505, y: 860, w: 300, h: 330 }, { x: 1212, y: 1655, w: 132, h: 210 }, { x: 838, y: 1958, w: 165, h: 244 },
  { x: 1405, y: 1985, w: 330, h: 232 }, { x: 960, y: 1440, w: 270, h: 110 }, { x: 370, y: 2300, w: 536, h: 150 },
  { x: 1262, y: 2300, w: 536, h: 150 }, { x: 358, y: 352, w: 1452, h: 178 },
];
/** 萤火虫分几群，同群一起飘、一起闪（各群节奏不同；同群的散在各处，看不出是一起的）。 */
export const FIREFLY_GROUPS = 8;
export interface Firefly { x: number; y: number; group: number }
export const FIREFLIES: readonly Firefly[] = (() => {
  const rand = seeded(4242);
  const list: Firefly[] = [];
  for (const zone of FIREFLY_ZONES) {
    const n = Math.max(3, Math.round(zone.w * zone.h / 16000));
    for (let i = 0; i < n; i++) {
      list.push({ x: round1(zone.x + rand() * zone.w), y: round1(zone.y + rand() * zone.h - 30), group: list.length % FIREFLY_GROUPS });
    }
  }
  return list;
})();
export const FIREFLY_MOTION: readonly Flier[] = (() => {
  const rand = seeded(777);
  return Array.from({ length: FIREFLY_GROUPS }, () => {
    const period = round1(5 + rand() * 5);
    return {
      points: [0, 1, 2, 3].map(() => [round1((rand() - 0.5) * 70), round1((rand() - 0.5) * 50)] as const),
      period, delay: round1(rand() * period), colors: ['#fbffc2', '#c8f25a'] as const,
    };
  });
})();

/** 多云、阴、雨天飘过的四团云影：所在高度、浓淡、飘过一趟的秒数、起始进度。 */
export const CLOUD_SHADES: readonly { y: number; opacity: number; period: number; delay: number }[] = [
  { y: 420, opacity: 0.12, period: 90, delay: 0 }, { y: 1350, opacity: 0.1, period: 120, delay: 38 },
  { y: 2150, opacity: 0.14, period: 105, delay: 70 }, { y: 880, opacity: 0.09, period: 140, delay: 20 },
];

/** 屏幕上的雨丝：一块可无缝平铺的格子（宽 w、高 h，n 条长 len 的斜线，斜率 = w / h，每圈正好平移一格）。 */
export interface RainSheet { w: number; h: number; lines: readonly (readonly [number, number])[]; len: number; stroke: number; period: number }
function rainSheet(seed: number, w: number, h: number, n: number, len: number, stroke: number, period: number): RainSheet {
  const rand = seeded(seed);
  return { w, h, len, stroke, period, lines: Array.from({ length: n }, () => [round1(rand() * w), round1(rand() * h)] as const) };
}
export const RAIN_SHEETS = { far: rainSheet(27, 27, 122, 5, 14, 1.1, 0.7), near: rainSheet(44, 44, 200, 6, 24, 1.6, 0.42) } as const;

/** 把一块雨格铺满 width × height（再各多铺一格，平移时不露边），得到一条 SVG 路径。 */
export function rainPath(sheet: RainSheet, width: number, height: number) {
  const dx = -sheet.len * sheet.w / sheet.h;
  const parts: string[] = [];
  for (let gx = -1; gx * sheet.w < width + sheet.w; gx++) {
    for (let gy = -1; gy * sheet.h < height + sheet.h; gy++) {
      for (const [x, y] of sheet.lines) parts.push(`M${round1(x + gx * sheet.w)} ${round1(y + gy * sheet.h)}l${round1(dx)} ${sheet.len}`);
    }
  }
  return parts.join('');
}

/** 多云、阴天被风吹过屏幕的落叶：纵向起点（屏高比例）、中途下坠、周期与起始进度、颜色。 */
export const LEAVES: readonly { y: number; dip: number; period: number; delay: number; color: string }[] = (() => {
  const rand = seeded(9090);
  return Array.from({ length: 7 }, (_, i) => {
    const period = round1(6 + rand() * 4);
    return { y: round1(rand() * 0.9 * 100) / 100, dip: round1(30 + rand() * 30), period, delay: round1(rand() * period), color: ['#7fb24a', '#a8c75a', '#e0b24a'][i % 3] };
  });
})();

/** 雨天打伞的颜色（按同学顺序轮流）。 */
export const UMBRELLAS = ['#e8738a', '#4f8fd6', '#f2c14e', '#5fb48a', '#9a7fd1', '#ee8a4f'] as const;

// ---- 动作（worklet，在 UI 线程按共用时钟算） ----

/** 第 seconds 秒时，周期 period、起始进度 delay 秒的循环走到哪（0～1）。 */
export function cycle(seconds: number, period: number, delay: number) {
  'worklet';
  const x = (seconds + delay) / period;
  return x - Math.floor(x);
}

/** 往返（0→1→0），两头放慢。 */
export function pingPong(p: number) {
  'worklet';
  const u = p < 0.5 ? p * 2 : 2 - p * 2;
  return u * u * (3 - 2 * u);
}

/** 涟漪：前 45% 从小圈扩开并变淡，其余时间看不见。 */
export function rippleAt(p: number) {
  'worklet';
  if (p >= 0.45) return { scale: 1, opacity: 0 };
  const u = p / 0.45, eased = 1 - (1 - u) * (1 - u);
  return { scale: 0.15 + 0.85 * eased, opacity: 0.85 * (1 - u) };
}

/** 沿闭合的几个点循环飞（每段两头放慢）。 */
export function loopAt(points: readonly (readonly [number, number])[], p: number) {
  'worklet';
  const n = points.length, at = p * n, i = Math.floor(at) % n, f = at - Math.floor(at);
  const s = f * f * (3 - 2 * f), a = points[i], b = points[(i + 1) % n];
  return { x: a[0] + (b[0] - a[0]) * s, y: a[1] + (b[1] - a[1]) * s };
}

/** 萤火虫一闪：暗→亮→稍暗→暗。 */
export function blinkAt(p: number) {
  'worklet';
  if (p < 0.35) return 0.15 + 0.85 * (p / 0.35);
  if (p < 0.6) return 1 - 0.1 * ((p - 0.35) / 0.25);
  return 0.9 - 0.75 * ((p - 0.6) / 0.4);
}
