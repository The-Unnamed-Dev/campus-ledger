// 地图上走动的同学：在道路网上随机挑目的地、按最短路走过去，到了停一会儿再出发（组长 11-26：寻路随机一点）。
// 纯逻辑，不依赖界面，便于单测；画法见 Walker.tsx。
import { ROAD_EDGES, ROAD_NODES } from './campusRoads';

export type Point = readonly [number, number];
export type Facing = 'left' | 'right' | 'front' | 'back';

/** 走路速度（世界单位 / 秒），与矢量样张里的同学差不多。 */
export const SPEED = 32;

const ADJ: number[][] = ROAD_NODES.map(() => []);
for (const [a, b] of ROAD_EDGES) { ADJ[a].push(b); ADJ[b].push(a); }
export const neighbors = (node: number): readonly number[] => ADJ[node];
const dist = (a: number, b: number) => Math.abs(ROAD_NODES[a][0] - ROAD_NODES[b][0]) + Math.abs(ROAD_NODES[a][1] - ROAD_NODES[b][1]);

/** 两个路口之间的最短路（含起点和终点）；不连通时返回只有起点的路线。 */
export function route(from: number, to: number): number[] {
  const best = ROAD_NODES.map(() => Infinity), prev = ROAD_NODES.map(() => -1), done = ROAD_NODES.map(() => false);
  best[from] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < best.length; i++) if (!done[i] && best[i] < Infinity && (u < 0 || best[i] < best[u])) u = i;
    if (u < 0 || u === to) break;
    done[u] = true;
    for (const v of ADJ[u]) if (best[u] + dist(u, v) < best[v]) { best[v] = best[u] + dist(u, v); prev[v] = u; }
  }
  if (best[to] === Infinity) return [from];
  const path = [to];
  while (path[0] !== from) path.unshift(prev[path[0]]);
  return path;
}

/** 下一个目的地：随机挑一个离得不太近的路口，免得原地打转。 */
export function pickDestination(at: number, rand: () => number): number {
  const far = ROAD_NODES.map((_, i) => i).filter(i => i !== at && dist(at, i) >= 300);
  const pool = far.length ? far : ROAD_NODES.map((_, i) => i).filter(i => i !== at);
  return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}

/** 到了目的地停多久（毫秒）：大多停一两秒，偶尔站久一点。 */
export function pauseMs(rand: () => number) {
  return rand() < 0.25 ? 3000 + rand() * 3000 : 900 + rand() * 1400;
}

export function facing(from: Point, to: Point): Facing {
  if (to[0] !== from[0]) return to[0] > from[0] ? 'right' : 'left';
  return to[1] > from[1] ? 'front' : 'back';
}

/** 一段直路走多久（毫秒）。 */
export const legMs = (from: Point, to: Point) => (Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1])) / SPEED * 1000;

/** 层次：画面里靠下（脚底 y 大）的东西在前面。物体用偶数层，同学用奇数层，永不打平。 */
export const objectZ = (footY: number) => Math.round(footY) * 2;
export const walkerZ = (footY: number) => Math.round(footY) * 2 + 1;

/** 横向占 x0～x1、脚底在 y 的物体（楼、树、灯……）。 */
export interface Occluder { y: number; x0: number; x1: number }
/** 同学身体的半宽（世界单位）。 */
export const HALF_WIDTH = 24;

/**
 * 竖着走时，层次要随位置变：只有与同学横向重叠的物体才需要换层。
 * 返回一路上要换层的位置（按行进顺序）和换层后的层号。横着走时 y 不变，不用换层。
 */
export function depthSteps(from: Point, to: Point, occluders: readonly Occluder[]) {
  if (from[1] === to[1]) return [];
  const x = from[0], down = to[1] > from[1];
  const lo = Math.min(from[1], to[1]), hi = Math.max(from[1], to[1]);
  const ys = [...new Set(occluders.filter(o => o.x0 < x + HALF_WIDTH && o.x1 > x - HALF_WIDTH && o.y > lo && o.y < hi).map(o => o.y))]
    .sort((a, b) => (down ? a - b : b - a));
  // 往下走过物体脚底后到它前面；往上走过之后到它后面。
  return ys.map(y => ({ at: Math.abs(y - from[1]) / (hi - lo), z: down ? objectZ(y) + 1 : objectZ(y) - 1 }));
}

/** 同学的衣服颜色（与矢量版 VK.KIDS 一致）。 */
export const KIDS = {
  blue: { shirt: '#4f8fd6', shirtD: '#3d74b3', hair: '#3b2a20', pants: '#3c3a52', pantsD: '#2c2a3e', bag: '#f2b33d' },
  pink: { shirt: '#e8738a', shirtD: '#c95a71', hair: '#5a3a28', pants: '#4a5a8a', pantsD: '#37446b', bag: '#f2b33d' },
  green: { shirt: '#5fb48a', shirtD: '#47936e', hair: '#2a2a2a', pants: '#3c3a52', pantsD: '#2c2a3e', bag: '#f2b33d' },
  yellow: { shirt: '#f2c14e', shirtD: '#d4a234', hair: '#3b2a20', pants: '#4a5a8a', pantsD: '#37446b', bag: '#e8738a' },
  purple: { shirt: '#9a7fd1', shirtD: '#7f66b3', hair: '#2a2a2a', pants: '#3c3a52', pantsD: '#2c2a3e', bag: '#5fb48a' },
  orange: { shirt: '#ee8a4f', shirtD: '#cf6f38', hair: '#5a3a28', pants: '#3c3a52', pantsD: '#2c2a3e', bag: '#4f8fd6' },
} as const;
export type Kid = (typeof KIDS)[keyof typeof KIDS];

/** 地图上的 8 个同学：颜色与出发路口（打散在南北各处）。 */
export const CAST: readonly { kid: keyof typeof KIDS; start: number }[] = [
  { kid: 'blue', start: 1 }, { kid: 'pink', start: 8 }, { kid: 'green', start: 12 }, { kid: 'yellow', start: 19 },
  { kid: 'purple', start: 24 }, { kid: 'orange', start: 6 }, { kid: 'blue', start: 16 }, { kid: 'pink', start: 26 },
];

/** 夜间：颜色往夜色 #151b45 混 58%（与矢量版的 fNight 滤镜一致）。 */
export function nightColor(hex: string, amount = 0.58) {
  const night = [0x15, 0x1b, 0x45];
  return '#' + [1, 3, 5].map((at, i) => {
    const mixed = Math.round(parseInt(hex.slice(at, at + 2), 16) * (1 - amount) + night[i] * amount);
    return mixed.toString(16).padStart(2, '0');
  }).join('');
}
