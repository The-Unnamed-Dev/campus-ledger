import { fireEvent, render } from '@testing-library/react-native';
import { createRef, ComponentRef } from 'react';
import { Pressable } from 'react-native';
import { CalendarGrid, MonthNavigation } from '../src/screens/calendar/CalendarGrid';
import { DatePickerSheet } from '../src/screens/calendar/DatePickerSheet';
import { monthDays } from '../src/screens/calendar/calendar';

it('所有日期（含零日和筛选外）均可选，并用读屏文字表达完整金额', async () => {
  const select = jest.fn();
  const days = monthDays('2026-12').map(date => ({ date, inRange: true, income: '0.00', expense: '0.00', balance: '0.00' }));
  days[0].expense = '9007199254740993.01';
  const view = await render(<CalendarGrid month="2026-12" days={days} today="2026-12-01" selected="2026-12-02" onSelect={select} />);
  const first = view.getByRole('button', { name: /2026年12月1日.*支出9007199254740993.01元/ });
  await fireEvent.press(first); expect(select).toHaveBeenCalledWith('2026-12-01');
  const zero = view.getByRole('button', { name: /2026年12月2日.*收入0.00元/ });
  expect(zero.props.accessibilityState.selected).toBe(true);
  await fireEvent.press(zero); expect(select).toHaveBeenLastCalledWith('2026-12-02');
  const excluded = days.map(day => ({ ...day, inRange: false, income: null, expense: null, balance: null }));
  await view.rerender(<CalendarGrid month="2026-12" days={excluded} today="2026-12-01" onSelect={select} />);
  await fireEvent.press(view.getByRole('button', { name: /2026年12月3日.*筛选范围外/ }));
  expect(select).toHaveBeenLastCalledWith('2026-12-03');
});
it('月份上限和下限禁用越界操作，跨年仍可切换', async () => {
  const change = jest.fn();
  const view = await render(<MonthNavigation month="1000-01" onChange={change} />);
  expect(view.getByRole('button', { name: '上个月' }).props.accessibilityState.disabled).toBe(true);
  expect(view.getByRole('button', { name: '上一年' }).props.accessibilityState.disabled).toBe(true);
  await view.rerender(<MonthNavigation month="9999-12" onChange={change} />);
  expect(view.getByRole('button', { name: '下个月' }).props.accessibilityState.disabled).toBe(true);
  await view.rerender(<MonthNavigation month="2026-12" onChange={change} />);
  await fireEvent.press(view.getByRole('button', { name: '下个月' })); expect(change).toHaveBeenCalledWith('2027-01');
});
it('日期选择遵守 PRD 范围，取消不改值，清除有独立操作', async () => {
  const pick = jest.fn(), close = jest.fn(), returnFocus = createRef<ComponentRef<typeof Pressable>>();
  const view = await render(<DatePickerSheet title="选择结束日期" value="2099-12-31" today="2026-12-01" min="2099-12-30" onPick={pick} onClose={close} returnFocus={returnFocus} />);
  expect(view.getByRole('button', { name: '下个月' }).props.accessibilityState.disabled).toBe(true);
  expect(view.getByRole('button', { name: /2099年12月29日/ }).props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(view.getByRole('button', { name: '取消' })); expect(close).toHaveBeenCalled(); expect(pick).not.toHaveBeenCalled();
  await fireEvent.press(view.getByRole('button', { name: '清除' })); expect(pick).toHaveBeenCalledWith(undefined);
  await fireEvent.press(view.getByRole('button', { name: /2099年12月31日/ })); expect(pick).toHaveBeenLastCalledWith('2099-12-31');
});
it('未选日期的选择器将初始月份限制在当前筛选边界内', async () => {
  const pick = jest.fn(), returnFocus = createRef<ComponentRef<typeof Pressable>>();
  const view = await render(<DatePickerSheet title="选择结束日期" min="2027-02-03" today="2026-11-14" onPick={pick} onClose={jest.fn()} returnFocus={returnFocus} />);
  expect(view.getByRole('button', { name: '上个月' }).props.accessibilityState.disabled).toBe(true);
  expect(view.getByRole('button', { name: /2027年2月2日/ }).props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(view.getByRole('button', { name: /2027年2月3日/ }));
  expect(pick).toHaveBeenCalledWith('2027-02-03');
});
