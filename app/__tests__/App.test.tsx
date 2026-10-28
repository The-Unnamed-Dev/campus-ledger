import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import App from '../App';

test('骨架首页初始渲染', async () => {
  const { getByText } = await render(<App />);
  expect(getByText('骨架测试 · 首页')).toBeTruthy();
});

test('进入详情页并传递参数', async () => {
  const { getByLabelText, getByTestId, getByText } = await render(<App />);
  fireEvent.press(getByLabelText('进入骨架测试详情页'));
  await waitFor(() => expect(getByTestId('sample-id-value')).toBeTruthy());
  expect(getByText('sample-001')).toBeTruthy();
});

test('从详情页返回首页', async () => {
  const { getByLabelText, getByText } = await render(<App />);
  fireEvent.press(getByLabelText('进入骨架测试详情页'));
  await waitFor(() => expect(getByLabelText('返回骨架测试首页')).toBeTruthy());
  fireEvent.press(getByLabelText('返回骨架测试首页'));
  await waitFor(() => expect(getByText('骨架测试 · 首页')).toBeTruthy());
});
