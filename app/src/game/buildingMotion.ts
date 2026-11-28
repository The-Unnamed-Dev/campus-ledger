// 楼上会动的小部件（蒸汽、旗、灯笼、毛巾、金币……）的关键帧，照矢量版 VK.CSS 逐个移植。
// 纯函数、可在 UI 线程（worklet）里跑：输入动画名与相位（0～1），输出位移（矢量用户坐标）、角度、缩放、斜切、透明度。
import type { PartAnim } from './campusArt';

export interface Motion { tx: number; ty: number; rot: number; sx: number; sy: number; kx: number; ky: number; opacity: number }

/** 近似 CSS ease-in-out。 */
function ease(x: number) {
  'worklet';
  return 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
}
/** 0% → 50% → 100% 来回一次（每半段 ease-in-out），返回 0 → 1 → 0。 */
function there(p: number) {
  'worklet';
  return ease(p < 0.5 ? p * 2 : 2 - p * 2);
}
/** 分段关键帧：stops 为 [位置, 值]，段内 ease-in-out；位置之外取端点值。 */
function frames(p: number, stops: readonly (readonly [number, number])[]) {
  'worklet';
  if (p <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    const [t1, v1] = stops[i], [t0, v0] = stops[i - 1];
    if (p <= t1) return v0 + (v1 - v0) * ease((p - t0) / (t1 - t0));
  }
  return stops[stops.length - 1][1];
}

/** 某时刻（秒）的相位：与 CSS 的 animation-delay 一致，循环播放。 */
export function phaseAt(seconds: number, period: number, delay: number) {
  'worklet';
  const x = (seconds - delay) / period;
  return x - Math.floor(x);
}

/** 不动时的样子（“移除动画”或首页不在前台）：蒸汽不显示，其余保持原位。 */
export function restMotion(anim: PartAnim): Motion {
  'worklet';
  return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, kx: 0, ky: 0, opacity: anim === 'steam' ? 0 : 1 };
}

export function partMotion(anim: PartAnim, p: number): Motion {
  'worklet';
  const m: Motion = { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, kx: 0, ky: 0, opacity: 1 };
  switch (anim) {
    case 'steam':   // 往上飘、变宽、先浓后散（linear）
      m.ty = -70 * p; m.sx = 0.8 + 0.5 * p;
      m.opacity = p < 0.25 ? 0.8 * p / 0.25 : 0.8 * (1 - (p - 0.25) / 0.75);
      break;
    case 'flag': { const e = there(p); m.sx = 1 - 0.14 * e; m.ky = -6 * e; break; }
    case 'swing': m.rot = -4 + 8 * there(p); break;
    case 'towel': m.kx = -5 + 11 * there(p); break;
    case 'coin': m.ty = -8 * there(p); break;
    case 'ball': m.ty = -70 * there(p); break;
    case 'ballsh': { const e = there(p); m.sx = m.sy = 1 - 0.4 * e; m.opacity = 1 - 0.52 * e; break; }
    case 'page': m.sx = frames(p, [[0.7, 1], [0.82, -1], [0.9, 1]]); break;
    case 'locker': m.sx = frames(p, [[0.55, 1], [0.65, -0.35], [0.85, -0.35], [1, 1]]); break;
    case 'note': m.rot = frames(p, [[0.8, 0], [0.88, -6], [0.94, 4], [1, 0]]); break;
    case 'bunting': m.rot = -3 + 6 * there(p); break;
    case 'lid': { const e = frames(p, [[0, 0], [0.3, 1], [0.6, 0]]); m.ty = -9 * e; m.rot = -3 * e; break; }
  }
  return m;
}
