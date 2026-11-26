// 镜头与楼位几何，移植自 Codex 静态评审稿 campus-scene-review-v3/camera.mjs（用户 11-25 通过）。
// 坐标单位是底图世界像素；镜头 { x, y } 为视口左上角对应的世界坐标，zoom 为“屏幕点 / 世界像素”。
import { CORE, FAMILY_ART, SITES, Site, WORLD } from './campusLayout';
import type { Building, Family } from './campus';

export interface Rect { x: number; y: number; width: number; height: number }
/** bottom：视口底部被浮层（小禾气泡）遮住的高度，取景时让开。 */
export interface View { width: number; height: number; bottom?: number }
export interface Camera { x: number; y: number; zoom: number }

export function siteOf(tile: { x: number; y: number }): Site {
  const site = SITES[tile.y * 5 + tile.x];
  if (!site || site.x !== tile.x || site.y !== tile.y) throw new Error('tile outside 5×6 campus');
  return site;
}

/**
 * 平铺在地面上的楼（篮球场）不能像立起来的楼那样以脚底压在地块前沿：
 * 缩小后让场地本体（图片下部 body 比例）在地基中居中，四周留出路沿；篮板立在后方可越出。
 */
const FLAT: Partial<Record<Family, { scale: number; body: number }>> = {
  court: { scale: 0.8, body: 0.51 },
};
const FLAT_MARGIN = 20;

/** 楼在世界中的外接框：脚底中心对准楼位，外圈小地块按 Codex 的上限缩小。 */
export function buildingRect(site: Site, family: Family): Rect {
  const art = FAMILY_ART[family];
  const base = site.widthCap === null ? art.width : Math.min(art.width, site.widthCap);
  const flat = FLAT[family];
  if (!flat) {
    const height = base * art.aspect;
    return { x: site.footX - base / 2, y: site.footY - height, width: base, height };
  }
  const { pad } = site;
  const width = Math.min(base * flat.scale, pad.width - 2 * FLAT_MARGIN, (pad.height - 2 * FLAT_MARGIN) / (art.aspect * flat.body));
  const height = width * art.aspect;
  const bottom = pad.y + pad.height / 2 + (height * flat.body) / 2;
  return { x: pad.x + pad.width / 2 - width / 2, y: bottom - height, width, height };
}

/** 地块框（不含楼），用于把相邻空地也框进镜头。 */
export function plotRect(site: Site): Rect {
  const building = site.plotWidth * 0.8;
  return { x: site.footX - site.plotWidth / 2, y: site.footY - building * 0.65, width: site.plotWidth, height: building * 0.7 };
}

export function union(rects: Rect[]): Rect {
  const x = Math.min(...rects.map(r => r.x));
  const y = Math.min(...rects.map(r => r.y));
  const right = Math.max(...rects.map(r => r.x + r.width));
  const bottom = Math.max(...rects.map(r => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

export function clampCamera(camera: Camera, view: View): Camera {
  const clamp = (value: number, size: number, visible: number) =>
    visible >= size ? (size - visible) / 2 : Math.max(0, Math.min(size - visible, value));
  return {
    zoom: camera.zoom,
    x: clamp(camera.x, WORLD.width, view.width / camera.zoom),
    // 纵向只按未被遮住的高度取景：地图底边可以拖到气泡上方。
    y: clamp(camera.y, WORLD.height, usableHeight(view) / camera.zoom),
  };
}

const usableHeight = (view: View) => view.height - (view.bottom ?? 0);

export const maxZoom = (view: View) => view.width / (CORE.width * 0.88);
export const minZoom = (view: View) => Math.min(view.width / WORLD.width, usableHeight(view) / WORLD.height) * 0.85;

/**
 * 默认镜头：框住全部已有楼与其相邻空地，楼少时限制最大放大；没有楼时停在中心广场；
 * 楼满 30 栋看全图。与评审稿不同，已有楼取实际占用的楼位（合成、拆除后可能不连续）。
 */
export function fitCamera(buildings: Pick<Building, 'family' | 'tile'>[], view: View): Camera {
  let target: Rect;
  if (buildings.length === 0) {
    target = { x: CORE.plaza.x - CORE.width * 0.47, y: CORE.plaza.y - CORE.width * 0.7, width: CORE.width * 0.94, height: CORE.width * 1.4 };
  } else if (buildings.length >= SITES.length) {
    target = { x: 0, y: 0, ...WORLD };
  } else {
    const occupied = new Map(buildings.map(item => [siteOf(item.tile).order, item.family]));
    const framed = new Set(occupied.keys());
    for (const order of occupied.keys()) for (const next of SITES[order - 1].neighbors) framed.add(next);
    const rects = [...framed].flatMap(order => {
      const site = SITES[order - 1];
      const family = occupied.get(order);
      return family ? [plotRect(site), buildingRect(site, family)] : [plotRect(site)];
    });
    const margin = CORE.width * 0.045;
    const raw = union(rects);
    const x = Math.max(0, raw.x - margin);
    const y = Math.max(0, raw.y - margin);
    target = {
      x, y,
      width: Math.min(WORLD.width, raw.x + raw.width + margin) - x,
      height: Math.min(WORLD.height, raw.y + raw.height + margin) - y,
    };
  }
  const zoom = Math.min(view.width / target.width, usableHeight(view) / target.height, maxZoom(view));
  return clampCamera({
    x: target.x + target.width / 2 - view.width / (2 * zoom),
    y: target.y + target.height / 2 - usableHeight(view) / (2 * zoom),
    zoom,
  }, view);
}

export const screenToWorld = (point: { x: number; y: number }, camera: Camera) =>
  ({ x: camera.x + point.x / camera.zoom, y: camera.y + point.y / camera.zoom });

/** 以屏幕上某点为中心缩放（双指缩放），缩放范围比默认镜头略宽。 */
export function zoomAt(camera: Camera, screen: { x: number; y: number }, zoom: number, view: View): Camera {
  const point = screenToWorld(screen, camera);
  const next = Math.max(minZoom(view), Math.min(maxZoom(view) * 1.7, zoom));
  return clampCamera({ x: point.x - screen.x / next, y: point.y - screen.y / next, zoom: next }, view);
}

/** 同一楼位上按画面纵深排序（楼底越靠下越在前）。 */
export function paintOrder<T extends Pick<Building, 'tile'>>(buildings: T[]) {
  return [...buildings].sort((a, b) => siteOf(a.tile).footY - siteOf(b.tile).footY);
}

/** 下一栋新楼会放的空格（行优先、从左到右，Spec 10 §3）。 */
export function nextSite(buildings: Pick<Building, 'tile'>[]): Site | undefined {
  const used = new Set(buildings.map(item => siteOf(item.tile).order));
  return SITES.find(site => !used.has(site.order));
}
