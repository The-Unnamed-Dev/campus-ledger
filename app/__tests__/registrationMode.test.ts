import { directRegistrationEnabled } from '../src/auth/registrationMode';

test('仅显式 enabled 的非生产环境启用调试注册形态', () => {
  expect(directRegistrationEnabled('enabled', false)).toBe(true);
  expect(directRegistrationEnabled('enabled', true)).toBe(false);
  expect(directRegistrationEnabled('disabled', false)).toBe(false);
  expect(directRegistrationEnabled(undefined, false)).toBe(false);
  expect(directRegistrationEnabled('true', false)).toBe(false);
  expect(directRegistrationEnabled('ENABLED', false)).toBe(false);
});

test('真实进程为生产环境时，即使显式给开启值也恒不启用', () => {
  const original = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    expect(directRegistrationEnabled('enabled')).toBe(false);
  } finally {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  }
});
