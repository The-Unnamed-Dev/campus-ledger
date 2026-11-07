import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import App from '../App';
import * as Keychain from 'react-native-keychain';

beforeEach(() => {
  jest.clearAllMocks();
  (Keychain.getGenericPassword as jest.Mock).mockResolvedValue(false);
});

test('冷启动无凭据显示登录表单和操作语义', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  expect(view.getByLabelText('账号')).toBeTruthy();
  expect(view.getByLabelText('密码').props.secureTextEntry).toBe(true);
  expect(view.queryByText('记下每一笔，慢慢积攒生活')).toBeNull();
});
test('密码可切换显示，未填写表单不发登录请求', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '显示密码' }));
  expect(view.getByLabelText('密码').props.secureTextEntry).toBe(false);
  await fireEvent.press(view.getByRole('button', { name: '登录' }));
  await waitFor(() => expect(view.getAllByRole('alert').length).toBe(2));
});
test('注册页可切换联系方式并返回登录', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '创建新账号' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '创建新账号' }));
  await waitFor(() => expect(view.getByLabelText('确认密码')).toBeTruthy());
  await fireEvent.press(
    view.getByRole('button', { name: '验证方式：邮箱（切换为手机）' }),
  );
  expect(view.getByLabelText('手机号')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '返回登录' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '登录' })).toBeTruthy(),
  );
});
test('找回密码入口可达，表单非法时提供字段反馈', async () => {
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '忘记密码？' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '忘记密码？' }));
  await waitFor(() =>
    expect(view.getByRole('button', { name: '申请重置链接' })).toBeTruthy(),
  );
  await fireEvent.press(view.getByRole('button', { name: '申请重置链接' }));
  await waitFor(() => expect(view.getAllByRole('alert').length).toBe(2));
});
test('密钥失效显示恢复与本机退出入口，不显示业务页面', async () => {
  (Keychain.getGenericPassword as jest.Mock).mockRejectedValueOnce(
    new Error('key invalid'),
  );
  const view = await render(<App />);
  await waitFor(() =>
    expect(view.getByRole('button', { name: '重新确认登录状态' })).toBeTruthy(),
  );
  expect(view.getByRole('button', { name: '退出本机账户' })).toBeTruthy();
  expect(view.queryByRole('button', { name: '编辑个人资料' })).toBeNull();
});
