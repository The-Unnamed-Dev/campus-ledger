import { act, fireEvent, render } from '@testing-library/react-native';
import * as Keychain from 'react-native-keychain';
import { CampusMap } from '../src/game/CampusMap';
import { CampusAlbum, unlockedLevels } from '../src/game/CampusAlbum';
import { BUILDING_ART, OBSTACLES, TRUNKS } from '../src/game/campusArt';
import { FAMILY_ART } from '../src/game/campusLayout';
import { ROAD_EDGES, ROAD_NODES } from '../src/game/campusRoads';
import { partMotion, phaseAt, restMotion } from '../src/game/buildingMotion';
import { LANE, legTarget, REST, rightOf, roomRight, route } from '../src/game/walkers';
import { MotionProvider } from '../src/motion/MotionProvider';
import { HomeAppearanceProvider } from '../src/theme/homeAppearance';

const FAMILIES = Object.keys(FAMILY_ART) as (keyof typeof FAMILY_ART)[];

describe('高等级楼素材（#144）', () => {
  it('11 种楼 × Lv1～Lv5 昼夜素材齐全，没有占位；会动的部件昼夜成对、转轴落在图片附近', () => {
    expect(FAMILIES).toHaveLength(11);
    for (const family of FAMILIES) {
      const levels = BUILDING_ART[family];
      expect(levels).toHaveLength(5);
      levels.forEach(level => {
        expect(level.day).toBeTruthy();
        expect(level.night).toBeTruthy();
        expect(level.day).not.toBe(level.night);
        for (const mode of ['day', 'night'] as const) {
          const box = level.box[mode];
          expect(box.width).toBeGreaterThan(0.8);
          expect(box.height).toBeGreaterThan(0.3);
          // 脚底（0, 0）在图片里：图片左右跨过脚底，底边在脚底附近
          expect(box.left).toBeLessThan(0);
          expect(box.left + box.width).toBeGreaterThan(0);
          expect(Math.abs(box.top + box.height)).toBeLessThan(0.15);
        }
        for (const part of level.parts) {
          expect(part.day).toBeTruthy();
          expect(part.night).toBeTruthy();
          expect(part.period).toBeGreaterThan(0.5);
          expect(part.unit).toBeGreaterThan(0);
          // 只平移的（金币、气球、篮球）转轴无关紧要
          if (part.anim === 'coin' || part.anim === 'ball') continue;
          for (const mode of ['day', 'night'] as const) {
            const [ox, oy] = part.box[mode].origin;
            expect(ox).toBeGreaterThan(-0.6); expect(ox).toBeLessThan(1.6);
            expect(oy).toBeGreaterThan(-0.6); expect(oy).toBeLessThan(1.6);
          }
        }
      });
    }
  });

  it('等级越高装饰越多：每种楼 Lv5 的会动部件不少于 Lv1', () => {
    for (const family of FAMILIES) {
      const levels = BUILDING_ART[family];
      expect(levels[4].parts.length).toBeGreaterThanOrEqual(levels[0].parts.length);
    }
    // 食堂 Lv1 的蒸笼盖、碗上的蒸汽会动
    expect(BUILDING_ART.canteen[0].parts.map(p => p.anim)).toEqual(expect.arrayContaining(['steam', 'lid']));
  });
});

describe('楼上部件的关键帧（与矢量版 VK.CSS 一致）', () => {
  it('蒸汽：往上飘 70、变宽，先浓（25% 时 0.8）后散', () => {
    expect(partMotion('steam', 0)).toMatchObject({ sx: 0.8, opacity: 0 });
    expect(partMotion('steam', 0).ty).toBeCloseTo(0);
    expect(partMotion('steam', 0.25).opacity).toBeCloseTo(0.8);
    const end = partMotion('steam', 0.999);
    expect(end.ty).toBeCloseTo(-70, 0);
    expect(end.sx).toBeCloseTo(1.3, 2);
    expect(end.opacity).toBeLessThan(0.01);
  });

  it('来回摆的：0% 与 100% 一样，50% 到另一头', () => {
    expect(partMotion('swing', 0).rot).toBeCloseTo(-4);
    expect(partMotion('swing', 0.5).rot).toBeCloseTo(4);
    expect(partMotion('swing', 1).rot).toBeCloseTo(-4);
    expect(partMotion('flag', 0.5)).toMatchObject({ sx: 0.86, ky: -6 });
    expect(partMotion('towel', 0.5).kx).toBeCloseTo(6);
    expect(partMotion('coin', 0.5).ty).toBeCloseTo(-8);
    expect(partMotion('ball', 0.5).ty).toBeCloseTo(-70);
    expect(partMotion('bunting', 0).rot).toBeCloseTo(-3);
  });

  it('分段的：书页翻过去再翻回来，快递柜门开一会儿再关，便签被风掀两下', () => {
    expect(partMotion('page', 0.5).sx).toBe(1);
    expect(partMotion('page', 0.82).sx).toBeCloseTo(-1);
    expect(partMotion('page', 0.95).sx).toBe(1);
    expect(partMotion('locker', 0.75).sx).toBeCloseTo(-0.35);
    expect(partMotion('note', 0.88).rot).toBeCloseTo(-6);
    expect(partMotion('note', 0.94).rot).toBeCloseTo(4);
    expect(partMotion('lid', 0.3)).toMatchObject({ ty: -9, rot: -3 });
    expect(partMotion('lid', 0.8).ty).toBeCloseTo(0);
  });

  it('相位按延迟错开；不动时蒸汽隐藏、其余停在原位', () => {
    expect(phaseAt(0.9, 2.6, 0.9)).toBe(0);
    expect(phaseAt(0, 2.6, 0.9)).toBeCloseTo(1 - 0.9 / 2.6);
    expect(restMotion('steam').opacity).toBe(0);
    expect(restMotion('flag')).toMatchObject({ tx: 0, ty: 0, rot: 0, sx: 1, opacity: 1 });
  });
});

describe('同学互相避让：靠右走，停下站路边', () => {
  const FEET = 10;
  const onRoad = (p: readonly [number, number], q: readonly [number, number]) => {
    const lane = { x: Math.min(p[0], q[0]) - FEET, y: Math.min(p[1], q[1]) - 4, x1: Math.max(p[0], q[0]) + FEET, y1: Math.max(p[1], q[1]) + 2 };
    for (const o of OBSTACLES) {
      if (lane.x < o.x + o.width - 1 && o.x < lane.x1 - 1 && lane.y < o.y + o.height - 1 && o.y < lane.y1 - 1) return false;
    }
    for (const t of TRUNKS) {
      const cx = Math.max(Math.min(p[0], q[0]), Math.min(t.x, Math.max(p[0], q[0])));
      const cy = Math.max(Math.min(p[1], q[1]), Math.min(t.y, Math.max(p[1], q[1])));
      if (Math.hypot(t.x - cx, t.y - cy) < 14) return false;
    }
    return true;
  };

  it('右手边：往东走是南侧，往西是北侧，往南是西侧，往北是东侧', () => {
    expect(rightOf([0, 0], [10, 0])).toEqual([0, 1]);
    expect(rightOf([10, 0], [0, 0])).toEqual([0, -1]);
    expect(rightOf([0, 0], [0, 10])).toEqual([-1, 0]);
    expect(rightOf([0, 10], [0, 0])).toEqual([1, 0]);
  });

  it('每段路两个方向的车道都在路面上、不碰树干灯柱；对向走的两人隔开', () => {
    for (const [a, b] of ROAD_EDGES) {
      for (const [p, q] of [[a, b], [b, a]]) {
        const d = Math.min(LANE, roomRight(p, q));
        expect(d).toBeGreaterThanOrEqual(0);
        const [rx, ry] = rightOf(ROAD_NODES[p], ROAD_NODES[q]);
        const P = [ROAD_NODES[p][0] + rx * d, ROAD_NODES[p][1] + ry * d] as const, Q = [ROAD_NODES[q][0] + rx * d, ROAD_NODES[q][1] + ry * d] as const;
        expect(onRoad(P, Q)).toBe(true);
      }
      // 对向两条车道之间的距离：路够宽时至少 2 × 6
      const gap = Math.min(LANE, roomRight(a, b)) + Math.min(LANE, roomRight(b, a));
      expect(gap).toBeGreaterThanOrEqual(12);
    }
  });

  it('沿任意路线走：每段起止点都在路面上，拐弯点在两条车道的交点，终点站在路边', () => {
    let pos: readonly [number, number] = ROAD_NODES[0];
    for (const [from, to] of [[0, 25], [25, 29], [29, 4], [4, 22]]) {
      const path = route(from, to);
      while (path.length >= 2) {
        const target = legTarget(path);
        const a = ROAD_NODES[path[0]], b = ROAD_NODES[path[1]];
        // 走的仍是这段路：沿路方向到达下一个路口，横向偏离不超过让路距离
        if (a[1] === b[1]) { expect(Math.abs(target[1] - b[1])).toBeLessThanOrEqual(REST); expect(target[0]).toBeCloseTo(b[0], -2); }
        else { expect(Math.abs(target[0] - b[0])).toBeLessThanOrEqual(REST); expect(target[1]).toBeCloseTo(b[1], -2); }
        expect(onRoad(target, target)).toBe(true);
        pos = target;
        path.shift();
      }
      // 停下时在最后一段的右手边
      const [rx, ry] = rightOf(ROAD_NODES[route(from, to).slice(-2)[0]], ROAD_NODES[to]);
      expect((pos[0] - ROAD_NODES[to][0]) * rx + (pos[1] - ROAD_NODES[to][1]) * ry).toBeGreaterThan(0);
    }
  });
});

describe('图鉴与地图上的等级', () => {
  it('解锁进度：每种楼最高到了几级就解锁到几级', () => {
    const top = unlockedLevels([{ family: 'canteen', level: 3 }, { family: 'canteen', level: 1 }, { family: 'dorm', level: 2 }]);
    expect(top.canteen).toBe(3);
    expect(top.dorm).toBe(2);
    expect(top.club).toBe(0);
  });

  async function withAppearance(ui: React.ReactElement) {
    jest.mocked(Keychain.getGenericPassword).mockReset().mockResolvedValue(false);
    const view = await render(<HomeAppearanceProvider><MotionProvider>{ui}</MotionProvider></HomeAppearanceProvider>);
    await act(async () => {});
    return view;
  }

  it('图鉴：已解锁的显示等级名，未解锁的是剪影', async () => {
    const view = await withAppearance(<CampusAlbum visible buildings={[{ family: 'canteen', level: 5 }, { family: 'library', level: 2 }]} onClose={jest.fn()} />);
    expect(view.getByTestId('album-progress').props.children).toBe('已解锁 7 / 55');
    expect(view.getByTestId('album-canteen-5-open')).toBeTruthy();
    expect(view.getByLabelText('食堂窗口 Lv5：风味餐厅')).toBeTruthy();
    expect(view.getByTestId('album-library-3-locked')).toBeTruthy();
    expect(view.getByLabelText('书店 Lv3：未解锁')).toBeTruthy();
    view.unmount();
  });

  it('地图按等级换楼的样子，并叠上会动的部件；图鉴按钮能打开', async () => {
    const buildings = [
      { id: 'b1', family: 'canteen' as const, level: 3, tile: { x: 0, y: 0 }, staff: [], hourlyRate: 0 },
      { id: 'b2', family: 'library' as const, level: 5, tile: { x: 1, y: 0 }, staff: [], hourlyRate: 0 },
    ];
    const view = await withAppearance(<CampusMap buildings={buildings} arrivals={[]} height={400} bubble="你好" onSettings={jest.fn()} onSettle={jest.fn()} />);
    await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 400 } } });
    expect(view.getByTestId('building-b1-lv3')).toBeTruthy();
    expect(view.getByTestId('building-b2-lv5')).toBeTruthy();
    const parts = BUILDING_ART.canteen[2].parts.length + BUILDING_ART.library[4].parts.length;
    expect(view.getAllByTestId('building-part')).toHaveLength(parts);
    await fireEvent.press(view.getByTestId('campus-album-button'));
    expect(view.getByTestId('album-canteen-3-open')).toBeTruthy();
    view.unmount();
  }, 15000);
});
