import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import App from '../App';

test('骨架首页初始渲染', async () => {
  const { getByText } = await render(<App />);
  expect(getByText('骨架测试 · 首页')).toBeTruthy();
});

test('进入详情页并传递参数', async () => {
  const { getByRole, getByText } = await render(<App />);
  await fireEvent.press(getByRole('button', { name: '进入骨架测试详情页' }));
  await waitFor(() =>
    expect(getByRole('button', { name: '返回骨架测试首页' })).toBeTruthy(),
  );
  expect(getByText('sample-001')).toBeTruthy();
});

test('从详情页返回首页', async () => {
  const { getByRole, getByText } = await render(<App />);
  await fireEvent.press(getByRole('button', { name: '进入骨架测试详情页' }));
  await waitFor(() =>
    expect(getByRole('button', { name: '返回骨架测试首页' })).toBeTruthy(),
  );
  await fireEvent.press(getByRole('button', { name: '返回骨架测试首页' }));
  await waitFor(() => expect(getByText('骨架测试 · 首页')).toBeTruthy());
});
