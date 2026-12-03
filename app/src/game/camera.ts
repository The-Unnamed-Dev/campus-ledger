// 镜头与楼位几何，移植自 Codex 静态评审稿 campus-scene-review-v3/camera.mjs（用户 11-25 通过）。
// 坐标单位是底图世界像素；镜头 { x, y } 为视口左上角对应的世界坐标，zoom 为“屏幕点 / 世界像素”。
import { CORE, FAMILY_ART, Rect, SITES, Site, WORLD } from './campusLayout';

export type { Rect };
import type { Building, BuildingLayout, Family } from './campus';
import type { Box } from './campusArt';

/** bottom：视口底部被浮层（小禾气泡）遮住的高度，取景时让开。 */
export interface View { width: number; height: number; bottom?: number }
export interface Camera { x: number; y: number; zoom: number }

export function siteOf(tile: { x: number; y: number }): Site {
  const site = SITES[tile.y * 5 + tile.x];
  if (!site || site.x !== tile.x || site.y !== tile.y) throw new Error('tile outside 5×6 campus');
  return site;
}

/** 楼的高宽比：高等级会长高（Lv1～Lv5）。 */
export const aspectOf = (family: Family, level = 1) => FAMILY_ART[family].aspects[Math.min(5, Math.max(1, level)) - 1];

/**
 * 楼种 family（等级 level）放在这个楼位时的显示宽度：不超过原宽、楼位宽度上限，楼高不超过楼位高度上限
 * （与矢量版 CAMPUS.widthFor 一致；高等级长高了，在高度受限的楼位上整体缩小）。
 */
export function widthFor(site: Site, family: Family, level = 1) {
  return Math.min(FAMILY_ART[family].width, site.maxWidth, site.maxHeight === null ? Infinity : site.maxHeight / aspectOf(family, level));
}

export function placeBuildingBox({ tile, family, level }: BuildingLayout, box: Box): Rect {
  const site = siteOf(tile);
  const width = widthFor(site, family, level);
  return { x: site.footX + box.left * width, y: site.footY + box.top * width, width: box.width * width, height: box.height * width };
}

/** 楼在世界中的外接框（楼体本身，不含影子）：脚底中心对准楼位。 */
export function buildingRect(site: Site, family: Family, level = 1): Rect {
  const width = widthFor(site, family, level);
  const height = width * aspectOf(family, level);
  return { x: site.footX - width / 2, y: site.footY - height, width, height };
}

/** 地块框（不含楼），用于把相邻空地也框进镜头。 */
export function plotRect(site: Site): Rect {
  return site.plot;
}

export function union(rects: Rect[]): Rect {
  const x = Math.min(...rects.map(r => r.x));
  const y = Math.min(...rects.map(r => r.y));
  const right = Math.max(...rects.map(r => r.x + r.width));
  const bottom = Math.max(...rects.map(r => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

export function overlaps(a: Rect, b: Rect | null | undefined): boolean {
  'worklet';
  return !!b && a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y;
}

export function clampCamera(camera: Camera, view: View): Camera {
  const clamp = (value: number, size: number, visible: number) =>
    visible >= size ? (size - visible) / 2 : Math.max(0, Math.min(size - visible, value));
  return {
    zoom: camera.zoom,
    x: clamp(camera.x, WORLD.width, view.width / camera.zoom),
    // 地图始终铺满视口，四边都不露出地图外的底色；最南一排拖到底时小禾气泡淡出让开（见 bubbleOpacity）。
    y: clamp(camera.y, WORLD.height, view.height / camera.zoom),
  };
}

/** 镜头离地图底边还剩这么多屏幕点以内时，小禾气泡淡出，让出最南一排楼。 */
export const BUBBLE_FADE = 24;

/** 小禾气泡的不透明度：镜头拖到地图底边附近时淡出；地图纵向无处可拖时始终显示。 */
export function bubbleOpacity(camera: Camera, view: View) {
  'worklet';
  const range = (WORLD.height - view.height / camera.zoom) * camera.zoom;
  if (range < BUBBLE_FADE * 2) return 1;
  const left = range - camera.y * camera.zoom;
  return Math.min(1, Math.max(0, left / BUBBLE_FADE));
}

const usableHeight = (view: View) => view.height - (view.bottom ?? 0);

/** 地图铺满整个视口（含气泡下方）的最小倍数：再缩小四周就会露出地图外的底色。 */
export const minZoom = (view: View) => Math.max(view.width / WORLD.width, view.height / WORLD.height);
export const maxZoom = (view: View) => Math.max(view.width / (CORE.width * 0.88), minZoom(view));

/**
 * 默认镜头：框住全部已有楼与其相邻空地，楼少时限制最大放大；没有楼时停在中心广场。
 * 与评审稿不同：已有楼取实际占用的楼位（合成、拆除后可能不连续）；地图始终铺满视口、不缩到露出四周底色，
 * 楼多到一屏放不下时（满 30 栋）以它们为中心取景，其余靠拖动查看。
 */
export function fitCamera(buildings: Pick<Building, 'family' | 'tile' | 'level'>[], view: View): Camera {
  let target: Rect;
  if (buildings.length === 0) {
    target = { x: CORE.plaza.x - CORE.width * 0.47, y: CORE.plaza.y - CORE.width * 0.7, width: CORE.width * 0.94, height: CORE.width * 1.4 };
  } else {
    const occupied = new Map(buildings.map(item => [siteOf(item.tile).order, item]));
    const frame = (withNeighbors: boolean): Rect => {
      const framed = new Set(occupied.keys());
      if (withNeighbors) for (const order of occupied.keys()) for (const next of SITES[order - 1].neighbors) framed.add(next);
      const rects = [...framed].flatMap(order => {
        const site = SITES[order - 1];
        const item = occupied.get(order);
        return item ? [plotRect(site), buildingRect(site, item.family, item.level)] : [plotRect(site)];
      });
      const margin = CORE.width * 0.045;
      const raw = union(rects);
      const x = Math.max(0, raw.x - margin);
      const y = Math.max(0, raw.y - margin);
      return {
        x, y,
        width: Math.min(WORLD.width, raw.x + raw.width + margin) - x,
        height: Math.min(WORLD.height, raw.y + raw.height + margin) - y,
      };
    };
    // 连同相邻空地一起框不下时，先保证已有的楼都在气泡上方。
    const fits = (rect: Rect) => rect.width <= view.width / minZoom(view) && rect.height <= usableHeight(view) / minZoom(view);
    target = frame(true);
    if (!fits(target)) target = frame(false);
  }
  const zoom = Math.max(minZoom(view), Math.min(view.width / target.width, usableHeight(view) / target.height, maxZoom(view)));
  const visible = usableHeight(view) / zoom;
  // 放得下就在气泡上方的区域里居中；放不下（满 30 栋）就在整个视口居中，其余靠拖动。
  const y = target.height <= visible
    ? target.y + target.height / 2 - visible / 2
    : target.y + target.height / 2 - view.height / (2 * zoom);
  // 默认镜头不停在底边附近，免得小禾气泡一打开就淡出。
  const rest = Math.max(0, WORLD.height - view.height / zoom - BUBBLE_FADE / zoom);
  return clampCamera({ x: target.x + target.width / 2 - view.width / (2 * zoom), y: Math.min(y, rest), zoom }, view);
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

/**
 * 点在世界坐标 point 上的楼：从画面最前面（脚底最靠下）的楼往后找，楼体外接框四周放宽一点，
 * 脚底以下再留一小条地基，手指点在楼脚边也算。点在空地上返回 undefined。
 */
export function buildingAt<T extends Pick<Building, 'family' | 'tile' | 'level'>>(buildings: T[], point: { x: number; y: number }): T | undefined {
  const front = paintOrder(buildings).reverse();
  return front.find(item => {
    const rect = buildingRect(siteOf(item.tile), item.family, item.level);
    const pad = rect.width * 0.06;
    return point.x >= rect.x - pad && point.x <= rect.x + rect.width + pad &&
      point.y >= rect.y - pad && point.y <= rect.y + rect.height + rect.width * 0.08;
  });
}
