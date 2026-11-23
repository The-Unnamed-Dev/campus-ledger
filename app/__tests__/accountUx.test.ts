import { ApiError } from '../src/api/client';
import { retryAria, retryLabel } from '../src/auth/phoneAuth';
import { errorMessage, fieldConstraints } from '../src/screens/auth/useAction';

describe('密码错误提示', () => {
  it('弱口令与长度不足分别给出精确文案', () => {
    const weak = new ApiError('VALIDATION_ERROR', '请求参数校验失败', 400, [
      { path: 'password', constraints: ['passwordWeak'] },
    ]);
    expect(errorMessage(weak)).toBe('密码过于简单，请重新设置！');
    const format = new ApiError('VALIDATION_ERROR', '请求参数校验失败', 400, [
      { path: 'newPassword', constraints: ['passwordFormat'] },
    ]);
    expect(errorMessage(format)).toBe('密码须为 6～128 个字符');
    const other = new ApiError('VALIDATION_ERROR', '请求参数校验失败', 400, [
      { path: 'account', constraints: ['matches'] },
    ]);
    expect(errorMessage(other)).toBe('填写的信息未通过校验，请检查后重试');
  });

  it('只读取字段路径下的约束名，不依赖响应文本', () => {
    expect(
      fieldConstraints([
        { path: 'password', constraints: ['passwordWeak', 1] },
        { path: 'account' },
        'noise',
      ]),
    ).toEqual(['passwordWeak']);
    expect(fieldConstraints(undefined)).toEqual([]);
    expect(fieldConstraints({ constraints: ['passwordWeak'] })).toEqual([]);
  });
});

describe('验证码发送按钮文案', () => {
  it('60 秒内按秒显示，超过后按分钟显示', () => {
    expect(retryLabel(59)).toBe('59s');
    expect(retryLabel(60)).toBe('60s');
    expect(retryLabel(61)).toBe('2分');
    expect(retryLabel(3600)).toBe('60分');
    expect(retryAria(60)).toBe('60 秒后可重发');
    expect(retryAria(3000)).toBe('50 分钟后可重发');
  });
});
