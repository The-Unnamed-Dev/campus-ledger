import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes } from 'node:crypto';
import { AuthKeys, equalDigest, loadAuthConfig } from '../../src/auth/auth-config.js';
import { ConfirmRegistrationDto, RegistrationDto, normalizeContact, requestKey } from '../../src/auth/registration.dto.js';
import { validPassword } from '../../src/auth/password-policy.js';

const valid = { account: ' Student_7 ', password: 'Z7!kP2', contactType: 'email', contact: 'Student+tag@EXAMPLE.COM' };
const errors = (body: object) => validate(plainToInstance(RegistrationDto, body), { whitelist: true, forbidNonWhitelisted: true });

describe('注册身份与运行时 DTO', () => {
  it('只折叠 ASCII 账号大小写；邮箱保留点和加号语义', async () => {
    const input = plainToInstance(RegistrationDto, valid);
    expect(await errors(valid)).toHaveLength(0);
    expect(input.account).toBe('student_7');
    expect(normalizeContact('email', input.contact)).toBe('student+tag@example.com');
    expect(normalizeContact('email', 's.t@example.com')).not.toBe(normalizeContact('email', 'st@example.com'));
    expect((await errors({ ...valid, account: 'Kevin' })).length).toBeGreaterThan(0);
  });
  it.each([
    { account: 'abc' }, { account: 'a'.repeat(33) }, { account: ['student'] },
    { contactType: 'sms' }, { contact: 'a@@example.com' }, { contact: '中@example.com' },
    { contact: `${'a'.repeat(65)}@example.com` }, { contact: 'a'.repeat(255) },
    { contact: 13800138000 }, { password: null }, { password: '123456' },
    { role: 'admin' }, { userId: 'victim' }, { enabled: true },
  ])('非法字段组合被拒绝：%j', async (change) => {
    expect((await errors({ ...valid, ...change })).length).toBeGreaterThan(0);
  });
  it('规范手机号而不猜测其他拨号方式', () => {
    expect(normalizeContact('phone', ' 13800138000 ')).toBe('+8613800138000');
    expect(normalizeContact('phone', '+8613800138000')).toBe('+8613800138000');
    expect(normalizeContact('phone', '+442079460123')).toBe('+442079460123');
    for (const phone of ['008613800138000', '+01', '+86 13800138000', '+1234567890123456']) {
      expect(normalizeContact('phone', phone)).toBeUndefined();
    }
    expect(normalizeContact('other', '13800138000')).toBeUndefined();
  });
  it('6/128 码点通过，5/129 拒绝，原值及空格不截断', () => {
    expect(validPassword('Z7!kP')).toBe(false);
    expect(validPassword('Z7!kP2')).toBe(true);
    expect(validPassword('🔐'.repeat(128))).toBe(true);
    expect(validPassword('🔐'.repeat(129))).toBe(false);
    expect(validPassword(' xYz! ')).toBe(true);
    expect(validPassword('undefined123')).toBe(true);
    expect(validPassword('undefined123', 'probe_account')).toBe(true);
    expect(validPassword('probe_account', 'probe_account')).toBe(false);
    expect(validPassword('probe_account123', 'probe_account')).toBe(false);
    for (const password of ['abc\u0000def', 'abc\ud800def', 'password', 'campus-ledger', 'student_7', 'student_7123']) {
      expect(validPassword(password, 'student_7')).toBe(false);
    }
  });
  it('密码格式与弱口令返回可判别的约束名', async () => {
    const format = await errors({ ...valid, password: 'abc' });
    expect(format[0]?.constraints).toHaveProperty('passwordFormat');
    expect(format[0]?.constraints).not.toHaveProperty('passwordWeak');
    const weak = await errors({ ...valid, password: 'password' });
    expect(weak[0]?.constraints).toHaveProperty('passwordWeak');
    expect(weak[0]?.constraints).not.toHaveProperty('passwordFormat');
    const same = await errors({ ...valid, account: 'student_7', password: 'student_7' });
    expect(same[0]?.constraints).toHaveProperty('passwordWeak');
  });

  it('确认 DTO 验证随机挑战定位、六位秘密及额外字段', async () => {
    const body = { ...valid, challengeId: 'a'.repeat(32), code: '001234' };
    expect(await validate(plainToInstance(ConfirmRegistrationDto, body))).toHaveLength(0);
    expect((await validate(plainToInstance(ConfirmRegistrationDto, { ...body, code: 1234 }))).length).toBeGreaterThan(0);
    expect((await validate(plainToInstance(ConfirmRegistrationDto, { ...body, challengeId: '../secret' }))).length).toBeGreaterThan(0);
    expect(requestKey(randomBytes(16).toString('hex'))).toHaveLength(32);
    for (const key of [undefined, [], 'short', 'a'.repeat(129), 'a'.repeat(22) + ',b']) expect(() => requestKey(key)).toThrow();
  });
});

describe('认证配置与分用途秘密校验', () => {
  const secret = randomBytes(32).toString('base64url');
  const source = { NODE_ENV: 'test', AUTH_DELIVERY_MODE: 'test', AUTH_HMAC_ACTIVE_KEY_ID: 'v1',
    AUTH_HMAC_KEYS: JSON.stringify({ v1: secret }) };
  it('默认禁用投递；显式测试配置及生产禁用配置合法', () => {
    expect(loadAuthConfig({ NODE_ENV: 'production' }).mode).toBe('disabled');
    expect(loadAuthConfig(source).keys.size).toBe(1);
    expect(loadAuthConfig({ ...source, NODE_ENV: 'production', AUTH_DELIVERY_MODE: 'disabled' }).mode).toBe('disabled');
  });
  it.each([
    { NODE_ENV: 'production' }, { NODE_ENV: undefined }, { AUTH_DELIVERY_MODE: 'auto' },
    { AUTH_HMAC_KEYS: undefined }, { AUTH_HMAC_KEYS: 'not-json' }, { AUTH_HMAC_KEYS: '[]' },
    { AUTH_HMAC_KEYS: 'null' }, { AUTH_HMAC_KEYS: '{}' }, { AUTH_HMAC_ACTIVE_KEY_ID: 'missing' },
    { AUTH_HMAC_KEYS: JSON.stringify({ v1: 'short' }) },
    { AUTH_HMAC_KEYS: JSON.stringify({ v1: 123 }) },
    { AUTH_HMAC_KEYS: JSON.stringify({ v1: secret, v2: secret }) },
    { AUTH_HMAC_KEYS: JSON.stringify({ 'x!': secret }) },
    { AUTH_HMAC_KEYS: JSON.stringify(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`v${i}`, secret]))) },
  ])('非法配置不回显输入（场景 %#）', (change) => {
    try { loadAuthConfig({ ...source, ...change }); throw new Error('未拒绝非法配置'); }
    catch (error) {
      expect((error as Error).message).toContain('认证配置无效');
      expect((error as Error).message).not.toContain(secret);
    }
  });
  it('验证码绑定用途、目标、挑战及密钥版本；错误长度摘要也拒绝', () => {
    const keys = new AuthKeys(loadAuthConfig(source));
    const parts = ['registration', 'id', 'account', 'email', 'a@example.com', '001234'];
    const digest = keys.digest('v1', 'challenge', parts);
    expect(equalDigest(digest, keys.digest('v1', 'challenge', parts))).toBe(true);
    expect(equalDigest(digest, keys.digest('v1', 'request', parts))).toBe(false);
    expect(equalDigest(digest, keys.digest('v1', 'challenge', [...parts, 'changed']))).toBe(false);
    expect(equalDigest('bad', digest)).toBe(false);
    expect(equalDigest(digest, 'bad')).toBe(false);
    expect(keys.keyFingerprint('v1')).toMatch(/^[a-f0-9]{64}$/);
    expect(() => keys.digest('missing', 'rate', parts)).toThrow();
    expect(() => keys.keyFingerprint('missing')).toThrow();
  });
});
