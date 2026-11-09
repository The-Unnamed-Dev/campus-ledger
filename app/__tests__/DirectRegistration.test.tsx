import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { DirectRegisterScreen, RegisterScreen } from '../src/screens/auth/AuthScreens';
import { directRegistrationEnabled } from '../src/auth/registrationMode';
import { ApiError } from '../src/api/client';

const mockPost = jest.fn();

jest.mock('../src/auth/context', () => ({
  useSession: () => ({
    manager: {
      publicClient: () => ({ post: (...args: unknown[]) => mockPost(...args) }),
    },
  }),
}));
jest.mock('../src/auth/useClearOnBlur', () => ({ useClearOnBlur: () => {} }));
jest.mock('../src/auth/registrationMode', () => ({
  directRegistrationEnabled: jest.fn(() => true),
}));

const navigation = {
  navigate: jest.fn(),
} as unknown as React.ComponentProps<typeof DirectRegisterScreen>['navigation'];
const screenProps = {
  navigation,
} as unknown as React.ComponentProps<typeof RegisterScreen>;

type View = Awaited<ReturnType<typeof render>>;
type Call = [string, object, { headers: Record<string, string> }];
const keys = () =>
  mockPost.mock.calls.map(call => (call as Call)[2].headers['Idempotency-Key']);

async function change(view: View, label: string, value: string) {
  await act(async () => {
    fireEvent.changeText(view.getByLabelText(label), value);
  });
}
async function press(view: View, name: string) {
  await act(async () => {
    fireEvent.press(view.getByRole('button', { name }));
  });
}
async function fillForm(view: View) {
  await change(view, '账号', ' Student_7 ');
  await change(view, '密码', 'Z7!kP2');
  await change(view, '确认密码', 'Z7!kP2');
}

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless =
    true;
});
beforeEach(() => {
  jest.clearAllMocks();
  (directRegistrationEnabled as jest.Mock).mockReturnValue(true);
  mockPost.mockResolvedValue({ registered: true });
});
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
});

test('调试注册页只收集账号密码，成功后返回登录页', async () => {
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  expect(view.getByText('开发/测试免验证码注册模式')).toBeTruthy();
  expect(view.queryByRole('button', { name: '获取验证码' })).toBeNull();
  expect(
    view.queryByRole('button', { name: '验证方式：邮箱（切换为手机）' }),
  ).toBeNull();
  expect(view.queryByLabelText('邮箱')).toBeNull();
  expect(view.queryByLabelText('验证码')).toBeNull();

  await press(view, '注册');
  expect(mockPost).not.toHaveBeenCalled();
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(navigation.navigate).toHaveBeenCalledWith('Login'),
  );
  expect(mockPost).toHaveBeenCalledTimes(1);
  const [path, body, options] = mockPost.mock.calls[0] as Call;
  expect(path).toBe('/auth/dev-registration');
  expect(body).toEqual({ account: 'student_7', password: 'Z7!kP2' });
  expect(options.headers['Idempotency-Key']).toMatch(/^[a-f0-9]{48}$/);
});

test('503 保留原请求身份，用户显式结束后换键重试成功', async () => {
  let calls = 0;
  mockPost.mockImplementation(async () => {
    calls += 1;
    if (calls <= 2) {
      throw new ApiError('SERVICE_UNAVAILABLE', '服务暂时不可用', 503);
    }
    return { registered: true };
  });
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(
      view.getByRole('button', { name: '结束原注册并重新提交' }),
    ).toBeTruthy(),
  );
  expect(mockPost).toHaveBeenCalledTimes(1);
  await press(view, '注册');
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
  expect(keys()[0]).toBe(keys()[1]);
  await press(view, '结束原注册并重新提交');
  await press(view, '注册');
  await waitFor(() =>
    expect(navigation.navigate).toHaveBeenCalledWith('Login'),
  );
  expect(mockPost).toHaveBeenCalledTimes(3);
  expect(keys()[2]).not.toBe(keys()[0]);
});

test('两次密码不一致时不发请求', async () => {
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await change(view, '账号', 'student_7');
  await change(view, '密码', 'Z7!kP2');
  await change(view, '确认密码', 'Another!Pass9');
  await press(view, '注册');
  expect(mockPost).not.toHaveBeenCalled();
  expect(navigation.navigate).not.toHaveBeenCalled();
});

test('参数被拒绝时只显示校验提示，不提供换键重试入口', async () => {
  mockPost.mockRejectedValue(new ApiError('VALIDATION_ERROR', '请求参数校验失败', 400));
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(view.getByText(/账号只用半角字母/)).toBeTruthy(),
  );
  expect(view.queryByRole('button', { name: '结束原注册并重新提交' })).toBeNull();
});

test('账号冲突时提示可尝试登录，不提供换键重试入口', async () => {
  mockPost.mockRejectedValue(new ApiError('REGISTRATION_UNAVAILABLE', '无法完成注册', 409));
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(view.getByText(/账号可能已存在/)).toBeTruthy(),
  );
  expect(view.queryByRole('button', { name: '结束原注册并重新提交' })).toBeNull();
});

test('限流时提示等待 Retry-After 并用原键确认，不提供换键入口', async () => {
  mockPost.mockRejectedValue(new ApiError('RATE_LIMITED', '操作过于频繁', 429));
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(view.getByText(/等待 Retry-After/)).toBeTruthy(),
  );
  expect(view.queryByText(/服务端未启用免验证注册开关/)).toBeNull();
  expect(view.queryByRole('button', { name: '结束原注册并重新提交' })).toBeNull();
});

test('服务端未启用开关时只提示核对配置，不显示结果未知文案', async () => {
  mockPost.mockRejectedValue(new ApiError('NOT_FOUND', '未启用', 404));
  const view = await render(<DirectRegisterScreen navigation={navigation} />);
  await fillForm(view);
  await press(view, '注册');
  await waitFor(() =>
    expect(view.getByText(/服务端未启用免验证注册开关/)).toBeTruthy(),
  );
  expect(view.queryByText(/暂时无法确认原操作结果/)).toBeNull();
  expect(view.queryByRole('button', { name: '结束原注册并重新提交' })).toBeNull();
});

test('开关关闭时注册页保持原两步验证码流程', async () => {
  (directRegistrationEnabled as jest.Mock).mockReturnValue(false);
  const view = await render(<RegisterScreen {...screenProps} />);
  expect(view.getByRole('button', { name: '获取验证码' })).toBeTruthy();
  expect(
    view.getByRole('button', { name: '验证方式：邮箱（切换为手机）' }),
  ).toBeTruthy();
  expect(view.getByLabelText('邮箱')).toBeTruthy();
  expect(view.queryByRole('button', { name: '注册' })).toBeNull();
  expect(view.queryByText('开发/测试免验证码注册模式')).toBeNull();
});
