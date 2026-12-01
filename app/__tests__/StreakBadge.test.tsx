import { act, render } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { withRepeat, withTiming } from 'react-native-reanimated';
import { StreakBadge } from '../src/components/StreakBadge';

let mockReduced = false;
jest.mock('../src/motion/MotionProvider', () => ({ useMotionReduced: () => mockReduced }));
jest.mock('react-native-reanimated', () => {
  const actual = jest.requireActual('react-native-reanimated');
  return {
    ...actual, __esModule: true, default: actual.default ?? actual,
    withTiming: jest.fn(actual.withTiming), withRepeat: jest.fn(actual.withRepeat),
  };
});

function badge(days?: number, active = true) {
  return <StreakBadge days={days} active={active} />;
}

function ignitionCount() {
  return jest.mocked(withTiming).mock.calls.filter(([, config]) => config?.duration === 200).length;
}

const originalAppState = AppState.currentState;
beforeEach(() => {
  mockReduced = false;
  AppState.currentState = 'active';
  jest.mocked(withTiming).mockClear();
  jest.mocked(withRepeat).mockClear();
});

afterEach(() => {
  AppState.currentState = originalAppState;
  jest.restoreAllMocks();
});

test.each([
  [0, '-', '已熄灭'],
  [1, '1', '已熄灭'],
  [6, '6', '已熄灭'],
  [7, '7', '已点亮'],
  [8, '8', '已点亮'],
  [100, '100', '已点亮'],
  [365, '365', '已点亮'],
  [999, '999', '已点亮'],
])('首次读取 %i 天时显示实际状态且火焰不播放点亮动作', async (days, display, flame) => {
  const view = await render(badge(days));
  expect(view.getByRole('text', { name: `连续记账 ${days} 天，火焰${flame}` })).toBeTruthy();
  expect(view.getByText(display)).toBeTruthy();
  expect(ignitionCount()).toBe(0);
  expect(withRepeat).toHaveBeenCalledTimes(days >= 7 ? 1 : 0);
});

test('只在 6→7 播放点亮动作，重复刷新与 7→8 不重启红线，断档后下一段可以再次点亮', async () => {
  const view = await render(badge(6));
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(1);
  expect(withTiming).toHaveBeenCalledWith(1, expect.objectContaining({ duration: 200 }));
  expect(view.getByRole('text', { name: '连续记账 7 天，火焰已点亮' })).toBeTruthy();

  await view.rerender(badge(7));
  await view.rerender(badge(8));
  expect(ignitionCount()).toBe(1);
  expect(withRepeat).toHaveBeenCalledTimes(1);
  expect(view.getByRole('text', { name: '连续记账 8 天，火焰已点亮' })).toBeTruthy();

  await view.rerender(badge(0));
  expect(view.getByText('-')).toBeTruthy();
  expect(view.getByRole('text', { name: '连续记账 0 天，火焰已熄灭' })).toBeTruthy();
  await view.rerender(badge(1));
  await view.rerender(badge(6));
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(2);
});

test('加载或失败显示不可用，待再次确认后才判定是否跨过门槛', async () => {
  const view = await render(badge());
  expect(view.getByRole('text', { name: '连续记账天数暂时不可用' })).toBeTruthy();
  expect(view.getByText('—')).toBeTruthy();

  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(0);
  await view.rerender(badge(6));
  await view.rerender(badge());
  expect(view.getByRole('text', { name: '连续记账天数暂时不可用' })).toBeTruthy();
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(1);
});

test('全屏记账面板挡住首页时暂缓点亮，退场后只播一次', async () => {
  const view = await render(badge(6));
  await view.rerender(badge(6, false));
  await view.rerender(badge(7, false));
  expect(ignitionCount()).toBe(0);

  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(1);
  await view.rerender(badge(7, false));
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(1);
});

test('直接从 6 天更新至 8 天保留红线的明暗变化，火焰不补播', async () => {
  const view = await render(badge(6));
  await view.rerender(badge(8));
  expect(view.getByRole('text', { name: '连续记账 8 天，火焰已点亮' })).toBeTruthy();
  expect(ignitionCount()).toBe(0);
});

test('开启减少动态效果时直接点亮，恢复动效设置后也不补播', async () => {
  const view = await render(badge(6));
  mockReduced = true;
  await view.rerender(badge(7));
  expect(view.getByRole('text', { name: '连续记账 7 天，火焰已点亮' })).toBeTruthy();
  expect(ignitionCount()).toBe(0);

  expect(withRepeat).not.toHaveBeenCalled();
  mockReduced = false;
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(0);
  expect(withRepeat).toHaveBeenCalledTimes(1);
});

test('已点亮的 7 天收到确认断档后立即熄灭', async () => {
  const view = await render(badge(7));
  await view.rerender(badge(0));
  expect(view.getByRole('text', { name: '连续记账 0 天，火焰已熄灭' })).toBeTruthy();
  expect(view.getByText('-')).toBeTruthy();
  expect(ignitionCount()).toBe(0);
});

test('后台收到 7 天时更新为静态，回到前台也不补播', async () => {
  const view = await render(badge(6));
  AppState.currentState = 'background';
  await view.rerender(badge(7));
  expect(view.getByRole('text', { name: '连续记账 7 天，火焰已点亮' })).toBeTruthy();
  AppState.currentState = 'active';
  await view.rerender(badge(7));
  expect(ignitionCount()).toBe(0);
});

test('退到后台时停止红线循环，回到前台后恢复且火焰不补播', async () => {
  const subscribe = jest.spyOn(AppState, 'addEventListener').mockClear();
  const view = await render(badge(7));
  const listener = subscribe.mock.calls.find(([event]) => event === 'change')?.[1];
  expect(listener).toBeDefined();
  expect(withRepeat).toHaveBeenCalledTimes(1);

  await act(() => listener?.('background'));
  await view.rerender(badge(8));
  expect(withRepeat).toHaveBeenCalledTimes(1);
  await act(() => listener?.('active'));
  expect(withRepeat).toHaveBeenCalledTimes(2);
  expect(ignitionCount()).toBe(0);
});
