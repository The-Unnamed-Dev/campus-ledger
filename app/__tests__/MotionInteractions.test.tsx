import { fireEvent, render, act } from '@testing-library/react-native';
import { Text } from 'react-native';
import { Sheet } from '../src/components/Sheet';
import { MotionPressable } from '../src/motion/primitives';
import { ReminderGateContext, type ReminderGate } from '../src/reminders/presentationGate';

let mockReduced = false;
jest.mock('../src/motion/MotionProvider', () => ({ useMotionReduced: () => mockReduced }));

describe('动效与操作生命周期', () => {
  beforeEach(() => { jest.useFakeTimers(); mockReduced = false; });
  afterEach(async () => { await act(() => jest.runOnlyPendingTimers()); jest.useRealTimers(); });

  it('退出动画尚未结束时重新打开，不会被旧定时器关闭', async () => {
    const onClose = jest.fn();
    const content = (visible: boolean) => <Sheet visible={visible} title="测试弹层" onClose={onClose}><Text>内容</Text></Sheet>;
    const view = await render(content(true));
    await view.rerender(content(false));
    await act(() => jest.advanceTimersByTime(60));
    await view.rerender(content(true));
    await act(() => jest.advanceTimersByTime(300));
    expect(view.getByRole('header', { name: '测试弹层' })).toBeTruthy();
    expect(view.getByRole('button', { name: '关闭弹层' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([false, true])('减少动态效果=%s 时点击立即执行，禁用后不执行', async reduced => {
    mockReduced = reduced;
    const press = jest.fn();
    const content = (disabled: boolean) => <MotionPressable accessibilityRole="button" accessibilityLabel="保存" accessibilityHint="保存测试内容" onPress={press} disabled={disabled}><Text>保存</Text></MotionPressable>;
    const view = await render(content(false));
    await fireEvent.press(view.getByRole('button', { name: '保存' }));
    expect(press).toHaveBeenCalledTimes(1);
    await view.rerender(content(true));
    await fireEvent.press(view.getByRole('button', { name: '保存' }));
    expect(press).toHaveBeenCalledTimes(1);
  });

  it('弹层退出期间不再暴露可点击的旧控件，静态模式也可重新打开', async () => {
    mockReduced = true;
    const content = (visible: boolean) => <Sheet visible={visible} title="测试弹层" onClose={() => {}}><Text>内容</Text></Sheet>;
    const view = await render(content(true));
    await view.rerender(content(false));
    expect(view.queryByRole('button', { name: '关闭弹层' })).toBeNull();
    await view.rerender(content(true));
    expect(view.getByRole('button', { name: '关闭弹层' })).toBeTruthy();
  });

  it.each([false, true])('减少动态效果=%s 时，弹层完全移除后才放行提醒浮层', async reduced => {
    mockReduced = reduced;
    const held = new Set<ReminderGate>();
    const register = (gate: ReminderGate) => { held.add(gate); return () => { held.delete(gate); }; };
    const content = (visible: boolean) => (
      <ReminderGateContext.Provider value={register}>
        <Sheet visible={visible} title="测试弹层" onClose={() => {}}><Text>内容</Text></Sheet>
      </ReminderGateContext.Provider>
    );
    const view = await render(content(true));
    expect(held.has('overlay')).toBe(true);
    await view.rerender(content(false));
    await act(() => jest.advanceTimersByTime(60));
    expect(held.has('overlay')).toBe(!reduced);
    await act(() => jest.advanceTimersByTime(200));
    expect(held.has('overlay')).toBe(false);
  });

  it('仅通过无障碍状态标记为禁用的分类也不可触发操作', async () => {
    const press = jest.fn();
    const view = await render(<MotionPressable accessibilityRole="button" accessibilityLabel="餐饮" accessibilityHint="选择分类" accessibilityState={{ disabled: true }} onPress={press}><Text>餐饮</Text></MotionPressable>);
    await fireEvent.press(view.getByRole('button', { name: '餐饮' }));
    expect(press).not.toHaveBeenCalled();
  });
});
