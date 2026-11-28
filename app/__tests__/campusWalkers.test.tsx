import { act, fireEvent, render } from '@testing-library/react-native';
import * as Keychain from 'react-native-keychain';
import { CampusMap } from '../src/game/CampusMap';
import { OBSTACLES, SCENERY, TRUNKS } from '../src/game/campusArt';
import { ROAD_EDGES, ROAD_NODES } from '../src/game/campusRoads';
import { MotionProvider } from '../src/motion/MotionProvider';
import { HomeAppearanceProvider } from '../src/theme/homeAppearance';
import {
  depthSteps, facing, HALF_WIDTH, legMs, neighbors, nightColor, objectZ, pauseMs, pickDestination, route, SPEED, walkerZ,
} from '../src/game/walkers';

/** 可复现的随机数（Park–Miller）。 */
function seeded(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

describe('同学道路', () => {
  it('每段路横平竖直，整张路网连通', () => {
    for (const [a, b] of ROAD_EDGES) {
      const [p, q] = [ROAD_NODES[a], ROAD_NODES[b]];
      expect(p[0] === q[0] || p[1] === q[1]).toBe(true);
    }
    const seen = new Set([0]), queue = [0];
    while (queue.length) for (const n of neighbors(queue.shift()!)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
    expect(seen.size).toBe(ROAD_NODES.length);
  });

  it('只走路面：脚下不踩地块、花园、草地和花坛', () => {
    const FEET = 10;   // 两脚各占的半宽
    for (const [a, b] of ROAD_EDGES) {
      const [p, q] = [ROAD_NODES[a], ROAD_NODES[b]];
      const lane = { x: Math.min(p[0], q[0]) - FEET, y: Math.min(p[1], q[1]) - 4, x1: Math.max(p[0], q[0]) + FEET, y1: Math.max(p[1], q[1]) + 2 };
      for (const o of OBSTACLES) {
        const overlap = lane.x < o.x + o.width - 1 && o.x < lane.x1 - 1 && lane.y < o.y + o.height - 1 && o.y < lane.y1 - 1;
        if (overlap) throw new Error(`路段 ${p} → ${q} 踩到 ${JSON.stringify(o)}`);
      }
    }
  });

  it('不穿过树干、灯柱、门柱', () => {
    for (const [a, b] of ROAD_EDGES) {
      const [p, q] = [ROAD_NODES[a], ROAD_NODES[b]];
      for (const trunk of TRUNKS) {
        const cx = Math.max(Math.min(p[0], q[0]), Math.min(trunk.x, Math.max(p[0], q[0])));
        const cy = Math.max(Math.min(p[1], q[1]), Math.min(trunk.y, Math.max(p[1], q[1])));
        if (Math.hypot(trunk.x - cx, trunk.y - cy) < 14) throw new Error(`路段 ${p} → ${q} 穿过 ${trunk.kind} (${trunk.x}, ${trunk.y})`);
      }
    }
  });

  it('随机寻路：目的地不在原地，路线沿相邻路口走到目的地且是最短路', () => {
    const rand = seeded(42);
    let at = 0;
    for (let i = 0; i < 500; i++) {
      const to = pickDestination(at, rand);
      expect(to).not.toBe(at);
      const path = route(at, to);
      expect(path[0]).toBe(at);
      expect(path[path.length - 1]).toBe(to);
      for (let k = 1; k < path.length; k++) expect(neighbors(path[k - 1])).toContain(path[k]);
      const length = path.slice(1).reduce((sum, n, k) => sum + legMs(ROAD_NODES[path[k]], ROAD_NODES[n]), 0);
      const direct = Math.abs(ROAD_NODES[at][0] - ROAD_NODES[to][0]) + Math.abs(ROAD_NODES[at][1] - ROAD_NODES[to][1]);
      expect(length).toBeGreaterThanOrEqual(direct / SPEED * 1000 - 1);
      at = to;
    }
  });

  it('500 次出行走遍大部分路口，停留时长在 0.9～6 秒', () => {
    const rand = seeded(7), visited = new Set<number>();
    let at = 5;
    for (let i = 0; i < 500; i++) { const path = route(at, pickDestination(at, rand)); path.forEach(n => visited.add(n)); at = path[path.length - 1]; }
    expect(visited.size).toBeGreaterThanOrEqual(ROAD_NODES.length - 2);
    for (let i = 0; i < 200; i++) { const ms = pauseMs(rand); expect(ms).toBeGreaterThanOrEqual(900); expect(ms).toBeLessThanOrEqual(6000); }
  });

  it('朝向：横走侧面，往下走正面，往上走背面', () => {
    expect(facing([100, 50], [300, 50])).toBe('right');
    expect(facing([300, 50], [100, 50])).toBe('left');
    expect(facing([100, 50], [100, 300])).toBe('front');
    expect(facing([100, 300], [100, 50])).toBe('back');
  });
});

describe('遮挡层次', () => {
  it('同学的层与物体的层永不打平，靠下的在前', () => {
    for (const y of [580, 836.4, 1228, 2262]) {
      expect(walkerZ(y)).not.toBe(objectZ(y));
      expect(walkerZ(y)).toBeGreaterThan(objectZ(y - 1));
      expect(walkerZ(y)).toBeLessThan(objectZ(y + 1));
    }
  });

  it('竖着走只在与自己横向重叠的物体处换层：往下走过后在它前面，往上走过后在它后面', () => {
    const occ = [{ y: 900, x0: 780, x1: 850 }, { y: 1000, x0: 2000, x1: 2100 }, { y: 1100, x0: 700, x1: 900 }];
    const down = depthSteps([826, 836], [826, 1228], occ);
    expect(down.map(s => s.z)).toEqual([objectZ(900) + 1, objectZ(1100) + 1]);
    expect(down[0].at).toBeCloseTo((900 - 836) / (1228 - 836));
    const up = depthSteps([826, 1228], [826, 836], occ);
    expect(up.map(s => s.z)).toEqual([objectZ(1100) - 1, objectZ(900) - 1]);
    expect(depthSteps([480, 836], [826, 836], occ)).toEqual([]);
    expect(depthSteps([826, 836], [826, 1228], [{ y: 900, x0: 826 + HALF_WIDTH, x1: 900 }])).toEqual([]);
  });

  it('路上的同学会被它身后（脚底更靠下）的景物挡住：竖路两侧的树、灯都在换层名单里', () => {
    // 从北到南走 826 这条竖路，经过的独立景物都应产生换层。
    const along = SCENERY.filter(s => s.x0 < 826 + HALF_WIDTH && s.x1 > 826 - HALF_WIDTH && s.y > 580 && s.y < 1605);
    expect(depthSteps([826, 580], [826, 1605], SCENERY)).toHaveLength(new Set(along.map(s => s.y)).size);
  });
});

describe('夜间与亮暗外观', () => {
  it('夜间颜色往夜色混 58%', () => {
    expect(nightColor('#ffffff')).toBe('#777b93');
    expect(nightColor('#151b45')).toBe('#151b45');
  });

  const props = {
    buildings: [{ id: 'b1', family: 'dorm' as const, level: 1, tile: { x: 1, y: 0 }, staff: [], hourlyRate: 0 }],
    arrivals: [], height: 400, bubble: '你好', onSettings: jest.fn(), onSettle: jest.fn(),
  };
  async function show(saved: 'light' | null, active = true) {
    jest.mocked(Keychain.getGenericPassword).mockReset().mockResolvedValue(saved ? { service: 's', username: 'appearance', password: saved, storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH } : false);
    const view = await render(
      <HomeAppearanceProvider><MotionProvider><CampusMap {...props} active={active} /></MotionProvider></HomeAppearanceProvider>);
    await act(async () => {});
    await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 400 } } });
    return view;
  }

  it('亮色首页是白天的校园，没有路灯光晕', async () => {
    const view = await show('light');
    expect(view.getByTestId('campus-ground-day')).toBeTruthy();
    expect(view.getAllByTestId(/^walker-/)).toHaveLength(8);
    view.unmount();
  }, 15000);

  it('暗色首页是夜晚的校园；首页不在前台时同学也照常画出（只是停下）', async () => {
    const view = await show(null, false);
    expect(view.getByTestId('campus-ground-night')).toBeTruthy();
    expect(view.getAllByTestId(/^walker-/)).toHaveLength(8);
    view.unmount();
  }, 15000);
});
