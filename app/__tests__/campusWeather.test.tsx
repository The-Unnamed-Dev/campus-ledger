import { act, fireEvent, render } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { CampusMap } from '../src/game/CampusMap';
import { CampusWeather } from '../src/game/campus';
import { WORLD } from '../src/game/campusLayout';
import {
  blinkAt, BUTTERFLIES, cycle, FIREFLIES, LAMP_FEET, loopAt, onPavement, PUDDLES, RAIN_SHEETS, rainPath, rippleAt, RIPPLES, weatherLook,
} from '../src/game/campusWeatherScene';
import { MotionProvider } from '../src/motion/MotionProvider';
import { HomeAppearanceProvider } from '../src/theme/homeAppearance';

describe('天气画面：五种', () => {
  it('白天：晴、多云·阴、雨；夜晚：晴（多云、阴同此）、雨', () => {
    expect(weatherLook('sunny', 'day')).toBe('sunny');
    expect(weatherLook('cloudy', 'day')).toBe('cloudy');
    expect(weatherLook('overcast', 'day')).toBe('cloudy');
    expect(weatherLook('rainy', 'day')).toBe('rain');
    for (const kind of ['sunny', 'cloudy', 'overcast'] as const) expect(weatherLook(kind, 'night')).toBe('night');
    expect(weatherLook('rainy', 'night')).toBe('nightRain');
  });
});

describe('天气摆放', () => {
  it('水洼和涟漪只落在路面和广场铺地上，不碰地块、花园、草地、花坛', () => {
    expect(PUDDLES.length).toBeGreaterThanOrEqual(18);
    expect(RIPPLES.length).toBeGreaterThanOrEqual(60);
    // 水洼由主体、右下一小片和反光组成，外接框按主体的 1.55 倍宽算
    for (const p of PUDDLES) expect(onPavement(p.x, p.y, p.rx * 1.55, p.ry * 1.3)).toBe(true);
    for (const r of RIPPLES) expect(onPavement(r.x, r.y, r.r, r.r * 0.4)).toBe(true);
  });

  it('花坛、地块中心不算路面', () => {
    expect(onPavement(1095, 1500, 10, 4)).toBe(false);   // 广场花坛
    expect(onPavement(614, 1417, 10, 4)).toBe(false);    // 1 号地块
    expect(onPavement(826, 1000, 10, 4)).toBe(true);     // 竖路
  });

  it('路灯倒影在 10 盏路灯脚下；蝴蝶、萤火虫都在地图里', () => {
    expect(LAMP_FEET).toHaveLength(10);
    for (const b of BUTTERFLIES) for (const [x, y] of b.points) expect(x > 0 && x < WORLD.width && y > 0 && y < WORLD.height).toBe(true);
    expect(FIREFLIES.length).toBeGreaterThanOrEqual(40);
    for (const f of FIREFLIES) expect(f.x > 0 && f.x < WORLD.width && f.y > 0 && f.y < WORLD.height).toBe(true);
  });

  it('同一种子每次摆法一样', () => {
    jest.isolateModules(() => {
      const again = require('../src/game/campusWeatherScene');
      expect(again.PUDDLES).toEqual(PUDDLES);
      expect(again.RIPPLES).toEqual(RIPPLES);
    });
  });
});

describe('天气动作', () => {
  it('循环进度在 0～1，整周期回到原处', () => {
    expect(cycle(0, 2, 0)).toBe(0);
    expect(cycle(3, 2, 0)).toBeCloseTo(0.5);
    expect(cycle(7.5, 2.5, 1)).toBeCloseTo(cycle(2.5, 2.5, 1));
  });

  it('涟漪扩开后看不见，下一圈从小圈开始', () => {
    expect(rippleAt(0)).toEqual({ scale: 0.15, opacity: 0.85 });
    expect(rippleAt(0.44).opacity).toBeLessThan(0.05);
    expect(rippleAt(0.7)).toEqual({ scale: 1, opacity: 0 });
  });

  it('萤火虫明暗首尾相接，不会突然跳亮', () => {
    expect(blinkAt(0)).toBeCloseTo(0.15);
    expect(blinkAt(0.9999)).toBeCloseTo(0.15, 2);
    expect(blinkAt(0.35)).toBeCloseTo(1);
  });

  it('飞行路线闭合：一圈结束回到起点', () => {
    const points = [[0, 0], [10, 0], [10, 10], [0, 10]] as const;
    expect(loopAt(points, 0)).toEqual({ x: 0, y: 0 });
    const end = loopAt(points, 0.99999);
    expect(end.x).toBeCloseTo(0, 2);
    expect(end.y).toBeCloseTo(0, 2);
  });

  it('雨丝铺满视口外再多一格；斜率等于格子宽高比，平移一格后与原图重合', () => {
    for (const sheet of Object.values(RAIN_SHEETS)) {
      const d = rainPath(sheet, 390, 400);
      const segments = d.split('M').filter(Boolean).map(part => part.split(/[l ]/).map(Number));
      for (const [, , dx, dy] of segments) expect(dx / dy).toBeCloseTo(-sheet.w / sheet.h, 1);
      const xs = segments.map(([x]) => x), ys = segments.map(([, y]) => y);
      expect(Math.min(...xs)).toBeLessThan(0);
      expect(Math.max(...xs)).toBeGreaterThan(390);
      expect(Math.min(...ys)).toBeLessThan(0);
      expect(Math.max(...ys)).toBeGreaterThan(400);
    }
  });
});

describe('地图上的天气', () => {
  const props = {
    buildings: [{ id: 'b1', family: 'dorm' as const, level: 1, tile: { x: 1, y: 0 }, staff: [], hourlyRate: 0 }],
    arrivals: [], height: 400, bubble: '你好', onSettings: jest.fn(), onSettle: jest.fn(),
  };
  async function show(saved: 'light' | 'dark', kind: CampusWeather | null) {
    jest.mocked(Keychain.getGenericPassword).mockReset().mockResolvedValue({ service: 's', username: 'appearance', password: saved, storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH });
    const weather = kind ? { kind, open: jest.fn(), opener: { current: null } } : undefined;
    const view = await render(
      <HomeAppearanceProvider><MotionProvider><CampusMap {...props} weather={weather} /></MotionProvider></HomeAppearanceProvider>);
    await act(async () => {});
    await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 400 } } });
    return view;
  }
  afterEach(() => jest.restoreAllMocks());

  it('白天晴：暖光、光束、蝴蝶；没有雨、没有伞', async () => {
    const view = await show('light', 'sunny');
    expect(view.getByTestId('weather-screen-sunny')).toBeTruthy();
    expect(view.getAllByTestId('weather-beam')).toHaveLength(3);
    expect(view.getAllByTestId('weather-butterfly')).toHaveLength(BUTTERFLIES.length);
    expect(view.queryByTestId('weather-ground-sunny')).toBeNull();
    expect(view.queryAllByTestId('weather-rain')).toHaveLength(0);
    expect(view.queryAllByTestId('rain-umbrella')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it.each(['cloudy', 'overcast'] as const)('白天%s：变灰、云影、落叶', async kind => {
    const view = await show('light', kind);
    expect(view.getByTestId('weather-screen-cloudy')).toBeTruthy();
    expect(view.getAllByTestId('weather-cloud')).toHaveLength(4);
    expect(view.getAllByTestId('weather-leaf')).toHaveLength(7);
    expect(view.queryAllByTestId('weather-butterfly')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it('白天雨：雨丝、水洼、涟漪，8 个同学都打伞；没有路灯倒影', async () => {
    const view = await show('light', 'rainy');
    expect(view.getAllByTestId('weather-rain')).toHaveLength(2);
    expect(view.getAllByTestId('weather-puddle')).toHaveLength(PUDDLES.length);
    expect(view.getAllByTestId('weather-ripple')).toHaveLength(RIPPLES.length);
    expect(view.getAllByTestId('rain-umbrella')).toHaveLength(8);
    expect(view.queryAllByTestId('weather-reflection')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it.each(['sunny', 'cloudy', 'overcast'] as const)('夜晚%s：月光与萤火虫，不下雨', async kind => {
    const view = await show('dark', kind);
    expect(view.getByTestId('weather-screen-night')).toBeTruthy();
    expect(view.getAllByTestId('weather-firefly')).toHaveLength(FIREFLIES.length);
    expect(view.queryAllByTestId('weather-rain')).toHaveLength(0);
    expect(view.queryAllByTestId('weather-cloud')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it('夜雨：雨丝、水洼、路灯倒影、打伞', async () => {
    const view = await show('dark', 'rainy');
    expect(view.getByTestId('weather-screen-nightRain')).toBeTruthy();
    expect(view.getAllByTestId('weather-rain')).toHaveLength(2);
    expect(view.getAllByTestId('weather-reflection')).toHaveLength(10);
    expect(view.getAllByTestId('rain-umbrella')).toHaveLength(8);
    expect(view.queryAllByTestId('weather-firefly')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it('没有天气数据时不画任何天气', async () => {
    const view = await show('light', null);
    expect(view.queryByTestId(/^weather-/)).toBeNull();
    expect(view.queryAllByTestId('rain-umbrella')).toHaveLength(0);
    view.unmount();
  }, 15000);

  it('天气层不接收触摸，拖动、点楼照常', async () => {
    const view = await show('light', 'rainy');
    expect(view.getByTestId('weather-screen-rain').props.pointerEvents).toBe('none');
    expect(view.getByTestId('weather-ground-rain').props.pointerEvents).toBe('none');
    expect(view.getByTestId('weather-air-rain').props.pointerEvents).toBe('none');
    view.unmount();
  }, 15000);

  it('移除动画时仍显示天气（静态画面）', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const view = await show('dark', 'rainy');
    await act(async () => {});
    expect(view.getAllByTestId('weather-rain')).toHaveLength(2);
    expect(view.getAllByTestId('rain-umbrella')).toHaveLength(8);
    view.unmount();
  }, 15000);
});
