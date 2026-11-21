import { describe, expect, it } from '@jest/globals';
import { loadAuthConfig } from '../../src/auth/auth-config.js';

const key = Buffer.alloc(32, 20).toString('base64url');
const hmac = { AUTH_HMAC_ACTIVE_KEY_ID: 'v1', AUTH_HMAC_KEYS: JSON.stringify({ v1: key }) };

describe('phone authentication deployment configuration', () => {
  it('defaults to disabled and leaves old routes available before cutover', () => {
    expect(loadAuthConfig({})).toMatchObject({ phoneMode: 'disabled', legacyPhoneWritesDisabled: false });
  });

  it('requires keys and restricts the test-only inbox to test/development', () => {
    expect(() => loadAuthConfig({ NODE_ENV: 'production', AUTH_PHONE_MODE: 'test', ...hmac })).toThrow();
    expect(() => loadAuthConfig({ NODE_ENV: 'test', AUTH_PHONE_MODE: 'test' })).toThrow();
    expect(loadAuthConfig({ NODE_ENV: 'test', AUTH_PHONE_MODE: 'test', ...hmac }))
      .toMatchObject({ phoneMode: 'test', legacyPhoneWritesDisabled: true });
  });

  it('requires dedicated credentials and rejects bypass registration when enabled', () => {
    expect(() => loadAuthConfig({ NODE_ENV: 'production', AUTH_PHONE_MODE: 'aliyun', ...hmac })).toThrow();
    expect(() => loadAuthConfig({ NODE_ENV: 'test', AUTH_PHONE_MODE: 'test', AUTH_DIRECT_REGISTRATION: 'enabled', ...hmac })).toThrow();
    expect(loadAuthConfig({ NODE_ENV: 'production', AUTH_PHONE_MODE: 'aliyun',
      ALIBABA_CLOUD_ACCESS_KEY_ID: 'testAccessKeyIdentifier', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'testAccessKeySecret', ...hmac }))
      .toMatchObject({ phoneMode: 'aliyun', legacyPhoneWritesDisabled: true });
  });

  it('limits Aliyun delivery to a specific canonical recipient in test mode', () => {
    const testEnv = { NODE_ENV: 'test', AUTH_PHONE_MODE: 'aliyun', ...hmac,
      ALIBABA_CLOUD_ACCESS_KEY_ID: 'testAccessKeyIdentifier', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'testAccessKeySecret' };
    const phone = '+8613800000000';
    expect(() => loadAuthConfig(testEnv)).toThrow();
    expect(() => loadAuthConfig({ ...testEnv, AUTH_PHONE_TEST_RECIPIENT: '13800000000' })).toThrow();
    expect(() => loadAuthConfig({ ...testEnv, NODE_ENV: 'production', AUTH_PHONE_TEST_RECIPIENT: phone })).toThrow();
    expect(loadAuthConfig({ ...testEnv, AUTH_PHONE_TEST_RECIPIENT: phone }).phoneTestRecipient).toBe(phone);
  });

  it('lets callers keep legacy writes closed after disabling SMS', () => {
    expect(loadAuthConfig({ AUTH_PHONE_LEGACY_WRITES: 'disabled' }))
      .toMatchObject({ phoneMode: 'disabled', legacyPhoneWritesDisabled: true });
  });
});
