import { ApiClient } from '../src/api/client';
import { campusWeather, entryLabel, parseCampus, parseSync, submitCitizenAction, xiaoheLine } from '../src/game/campus';
import { FAMILY_ART, SITES, WORLD } from '../src/game/campusLayout';
import { aspectOf, bubbleOpacity, buildingRect, clampCamera, fitCamera, nextSite, overlaps, siteOf, widthFor, zoomAt } from '../src/game/camera';

const view = { width: 390, height: 450, bottom: 86 };
const usable = view.height - view.bottom;
const tile = (order: number) => ({ x: (order - 1) % 5, y: Math.floor((order - 1) / 5) });
const build = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, family: 'canteen' as const, level: 1, tile: tile(i + 1) }));
const snapshot = (buildings = build(2), used = 2) => ({
  rulesVersion: 'campus-v1', businessDay: '2026-11-25', serverNow: '2026-11-25T04:00:00.000Z', season: '2026-11',
  seasonScore: buildings.length, coins: 200, vault: { amount: 0, cap: 1000 }, land: { columns: 5, rows: 6 },
  buildings: buildings.map(b => ({ ...b, staff: [], hourlyRate: 0 })), citizens: [], quota: { used, limit: 5 },
  weather: null, streakDays: 0, exchange: { available: false, weekRemaining: 0 }, settledSeason: null,
});

describe('楼位表与镜头', () => {
  it('访客标记与变高的气泡重叠时让位，贴边或气泡收起时可以显示', () => {
    const pin = { x: 125, y: 355, width: 104, height: 40 };
    const speech = { x: 16, y: 395, width: 328, height: 58 };
    expect(overlaps(pin, speech)).toBe(false);
    expect(overlaps(pin, { ...speech, y: 365, height: 88 })).toBe(true);
    expect(overlaps(pin, undefined)).toBe(false);
  });

  it('服务器 30 个坐标对应 30 个不同楼位', () => {
    expect(SITES).toHaveLength(30);
    expect(new Set(SITES.map(s => `${s.footX},${s.footY}`)).size).toBe(30);
    SITES.forEach(s => expect(siteOf({ x: s.x, y: s.y })).toBe(s));
  });

  it.each([1, 3, 11, 15, 18])('%i 栋时默认镜头框住全部已有楼，且不被底部气泡遮住', n => {
    const buildings = build(n);
    const cam = fitCamera(buildings, view);
    for (const b of buildings) {
      const r = buildingRect(siteOf(b.tile), b.family);
      expect(r.x).toBeGreaterThanOrEqual(cam.x - 1);
      expect(r.y).toBeGreaterThanOrEqual(cam.y - 1);
      expect(r.x + r.width).toBeLessThanOrEqual(cam.x + view.width / cam.zoom + 1);
      expect(r.y + r.height).toBeLessThanOrEqual(cam.y + usable / cam.zoom + 1);
    }
  });

  it.each([0, 1, 3, 11, 15, 18, 24, 29, 30])('%i 栋时默认镜头里地图铺满视口（含气泡下方），四周不露底色', n => {
    for (const v of [view, { width: 411, height: 473, bottom: 86 }, { width: 600, height: 300, bottom: 86 }]) {
      const cam = fitCamera(build(n), v);
      expect(cam.x).toBeGreaterThanOrEqual(-0.01);
      expect(cam.y).toBeGreaterThanOrEqual(-0.01);
      expect(cam.x + v.width / cam.zoom).toBeLessThanOrEqual(WORLD.width + 0.01);
      expect(cam.y + v.height / cam.zoom).toBeLessThanOrEqual(WORLD.height + 0.01);
      // 默认镜头下小禾气泡完整显示。
      expect(bubbleOpacity(cam, v)).toBe(1);
    }
  });

  it('拖到哪里都不露出地图外的底色；拖到底时气泡淡出，最南一排完整露出', () => {
    const phone = { width: 411, height: 473, bottom: 86 };
    const cam = fitCamera(build(30), phone);
    for (const [dx, dy] of [[-1e5, -1e5], [1e5, 1e5], [-1e5, 1e5], [1e5, -1e5]]) {
      const moved = clampCamera({ ...cam, x: cam.x + dx, y: cam.y + dy }, phone);
      expect(moved.x).toBeGreaterThanOrEqual(0);
      expect(moved.y).toBeGreaterThanOrEqual(0);
      expect(moved.x + phone.width / moved.zoom).toBeLessThanOrEqual(WORLD.width + 0.01);
      expect(moved.y + phone.height / moved.zoom).toBeLessThanOrEqual(WORLD.height + 0.01);
    }
    const bottom = clampCamera({ ...cam, y: 1e5 }, phone);
    expect(bubbleOpacity(bottom, phone)).toBe(0);
    for (const order of [27, 28, 29, 30]) {
      const r = buildingRect(SITES[order - 1], 'canteen');
      expect(r.y).toBeGreaterThanOrEqual(bottom.y);
      expect(r.y + r.height).toBeLessThanOrEqual(bottom.y + phone.height / bottom.zoom);
    }
  });

  it('楼越多镜头越远；满 30 栋时铺满视口、以校园中心取景，不再缩成整张图', () => {
    const zooms = [0, 3, 15, 30].map(n => fitCamera(build(n), view).zoom);
    expect(zooms[1]).toBeGreaterThanOrEqual(zooms[2]);
    expect(zooms[2]).toBeGreaterThanOrEqual(zooms[3]);
    const full = fitCamera(build(30), view);
    expect(full.zoom).toBeCloseTo(Math.max(view.width / WORLD.width, view.height / WORLD.height));
    const centre = full.y + view.height / full.zoom / 2;
    expect(Math.abs(centre - WORLD.height / 2)).toBeLessThan(WORLD.height * 0.05);
  });

  it('合成/拆除后楼位不连续也能取景；下一栋按行优先补空格', () => {
    const sparse = [{ id: 'a', family: 'dorm' as const, level: 2, tile: tile(7) }];
    expect(() => fitCamera(sparse, view)).not.toThrow();
    expect(nextSite(sparse)?.order).toBe(1);
    expect(nextSite(build(30))).toBeUndefined();
  });

  it('任何楼种、任何等级放在任何楼位：脚底在地块里，不比地块宽太多，不把后排楼挡掉一大块（与矢量版 CAMPUS.widthFor 一致）', () => {
    for (const s of SITES) {
      expect(s.footX).toBeGreaterThan(s.plot.x);
      expect(s.footX).toBeLessThan(s.plot.x + s.plot.width);
      expect(s.footY).toBeGreaterThan(s.plot.y);
      expect(s.footY).toBeLessThan(s.plot.y + s.plot.height + 30);
      for (const family of Object.keys(FAMILY_ART) as (keyof typeof FAMILY_ART)[]) for (const level of [1, 2, 3, 4, 5]) {
        const r = buildingRect(s, family, level);
        expect(r.width).toBeLessThanOrEqual(Math.min(FAMILY_ART[family].width, s.plot.width + 24) + 0.01);
        if (s.maxHeight !== null) expect(r.height).toBeLessThanOrEqual(s.maxHeight + 0.01);
        expect(r.height / r.width).toBeCloseTo(aspectOf(family, level));
        // 最南一排不挡南门院墙（y 2440）。
        if (s.footY > 2600) expect(r.y).toBeGreaterThanOrEqual(2440 - 0.01);
      }
    }
    // 11 号地块只有 287 宽：原样 335 宽的小卖部会压到路，限到 311 以内。
    expect(widthFor(SITES[10], 'store')).toBeLessThanOrEqual(311);
  });

  it('高等级只长高、不变宽：同一楼位上等级越高楼顶越高（或在高度受限处整体缩小、楼顶不超上限）', () => {
    for (const family of Object.keys(FAMILY_ART) as (keyof typeof FAMILY_ART)[]) {
      const aspects = FAMILY_ART[family].aspects;
      expect(aspects).toHaveLength(5);
      for (let i = 1; i < 5; i++) expect(aspects[i]).toBeGreaterThanOrEqual(aspects[i - 1] - 1e-4);
      expect(FAMILY_ART[family].names).toHaveLength(5);
      // 长高不超过 Lv1 的 25%，在受限楼位上最多缩到 80%
      expect(aspects[4] / aspects[0]).toBeLessThan(1.25);
      for (const s of SITES) expect(widthFor(s, family, 5) / widthFor(s, family, 1)).toBeGreaterThan(0.79);
    }
    expect(aspectOf('canteen', 9)).toBe(aspectOf('canteen', 5));
  });

  it('双指缩放有上下限', () => {
    const cam = fitCamera(build(3), view);
    expect(zoomAt(cam, { x: 100, y: 100 }, 99, view).zoom).toBeLessThan(1);
    // 缩到最小也铺满视口。
    expect(zoomAt(cam, { x: 100, y: 100 }, 0.0001, view).zoom).toBeCloseTo(Math.max(view.width / WORLD.width, view.height / WORLD.height));
  });
});

describe('快照与补建结果校验', () => {
  it.each([
    ['sunny', '晴', '产量 +10%'], ['cloudy', '多云', '产量不变'],
    ['overcast', '阴', '产量不变'], ['rainy', '雨', '产量 −10%'],
  ] as const)('保留服务端天气 %s 并展示契约中的产量影响', (weather, label, production) => {
    expect(parseCampus({ ...snapshot(), weather }).weather).toBe(weather);
    expect(campusWeather[weather]).toEqual({ label, production });
  });

  it.each([undefined, null, 'snowy', 'constructor', 0])('不支持的天气 %p 不影响读取地图', weather => {
    expect(parseCampus({ ...snapshot(), weather })).toMatchObject({ weather: null, buildings: expect.any(Array) });
  });

  it('接受 #127 接口示例结构', () => {
    const campus = parseCampus(snapshot());
    expect(campus.buildings).toHaveLength(2);
    const sync = parseSync({ built: [{ building: snapshot().buildings[1], entry: { id: 'e', direction: 'expense', amount: '12.50', categoryName: '餐饮', occurredOn: '2026-11-25' } }], landFull: false, campus: snapshot() });
    expect(sync.built[0].entry.id).toBe('e');
    expect(entryLabel(sync.built[0].entry)).toBe('餐饮 ¥12.5');
  });

  it.each([
    ['未知楼种', { ...snapshot(), buildings: [{ ...snapshot().buildings[0], family: 'tower' }] }],
    ['重复格子', { ...snapshot(), buildings: [snapshot().buildings[0], { ...snapshot().buildings[0], id: 'x' }] }],
    ['坐标越界', { ...snapshot(), buildings: [{ ...snapshot().buildings[0], tile: { x: 5, y: 0 } }] }],
    ['规则版本不符', { ...snapshot(), rulesVersion: 'campus-v3' }],
  ])('%s 时拒绝', (_name, value) => {
    expect(() => parseCampus(value)).toThrow();
  });

  it.each([['campus-v1', 20], ['campus-v2', 300]])('按 %s 校验当前快照或旧回执中的周额度', (rulesVersion, limit) => {
    const data = { ...snapshot(), rulesVersion, exchange: { available: true, weekRemaining: limit } };
    expect(parseCampus(data).exchange).toEqual(data.exchange);
    expect(() => parseCampus({ ...data, exchange: { available: true, weekRemaining: limit + 1 } })).toThrow();
  });

  it('v2 快照允许保留并领取超出 100 币的新上限但未超过旧上限的存量', async () => {
    const campus = { ...snapshot(), rulesVersion: 'campus-v2', vault: { amount: 0, cap: 100 } };
    expect(parseCampus({ ...campus, vault: { amount: 120, cap: 100 } }).vault).toEqual({ amount: 120, cap: 100 });
    expect(() => parseCampus({ ...campus, vault: { amount: 1001, cap: 100 } })).toThrow();

    const client = (collected: number) => new ApiClient({ baseUrl: 'https://api.example.com', fetchImpl: jest.fn(async () => ({
      ok: true, status: 200, json: async () => ({ data: { campus, collected } }),
    })) as unknown as typeof fetch });
    const signal = new AbortController().signal;
    await expect(submitCitizenAction(client(120), { kind: 'collect' }, 'k'.repeat(32), signal))
      .resolves.toMatchObject({ collected: 120 });
    await expect(submitCitizenAction(client(1001), { kind: 'collect' }, 'k'.repeat(32), signal))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('新建的楼不在快照里时拒绝', () => {
    expect(() => parseSync({ built: [{ building: { id: 'ghost', family: 'club', level: 1, tile: { x: 4, y: 5 } }, entry: { direction: 'income', amount: '1.00', categoryName: null } }], landFull: false, campus: snapshot() })).toThrow();
  });
});

describe('小禾气泡', () => {
  it('今日已满、地块已满与空校园', () => {
    const full = parseCampus(snapshot(build(5), 5));
    expect(xiaoheLine(full, 'quotaFull')).toContain('今天的 5 栋楼已经盖满啦');
    expect(xiaoheLine(full, 'landFull')).toContain('30 块地都盖满');
    expect(xiaoheLine(parseCampus(snapshot([], 0)), null)).toContain('第一栋楼');
    expect(entryLabel({ direction: 'income', amount: '100.00', categoryName: null })).toBe('未分类 +¥100');
  });
});
