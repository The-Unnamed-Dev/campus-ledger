import { AccessibilityInfo, Text } from 'react-native';
import { act, render } from '@testing-library/react-native';
import { MotionProvider, useMotionReduced } from '../src/motion/MotionProvider';

function Preference() {
  const reduced = useMotionReduced();
  return <Text accessibilityLabel="动效偏好" accessibilityHint="显示系统减少动态效果偏好">{reduced ? '静态' : '动态'}</Text>;
}

describe('系统减少动态效果', () => {
  let listener: (value: boolean) => void;
  const remove = jest.fn();
  beforeEach(() => {
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((name, callback) => {
      if (name === 'reduceMotionChanged') listener = callback as (value: boolean) => void;
      return { remove };
    });
    remove.mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  it('读取设置前保持静态，读取成功后响应运行中的设置变更', async () => {
    let resolve!: (value: boolean) => void;
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(done => { resolve = done; }));
    const view = await render(<MotionProvider><Preference /></MotionProvider>);
    expect(view.getByText('静态')).toBeTruthy();
    await act(async () => resolve(false));
    expect(view.getByText('动态')).toBeTruthy();
    await act(() => listener(true));
    expect(view.getByText('静态')).toBeTruthy();
    await act(() => listener(false));
    expect(view.getByText('动态')).toBeTruthy();
    await view.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('较晚返回的初始查询不会覆盖较新的系统事件', async () => {
    let resolve!: (value: boolean) => void;
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(done => { resolve = done; }));
    const view = await render(<MotionProvider><Preference /></MotionProvider>);
    await act(() => listener(true));
    await act(async () => resolve(false));
    expect(view.getByText('静态')).toBeTruthy();
  });

  it('读取失败时保留静态模式，仍可响应后续系统事件', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockRejectedValue(new Error('unavailable'));
    const view = await render(<MotionProvider><Preference /></MotionProvider>);
    await act(async () => {});
    expect(view.getByText('静态')).toBeTruthy();
    await act(() => listener(false));
    expect(view.getByText('动态')).toBeTruthy();
  });
});
