import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AuthRequest } from '../../src/generated/prisma/client.js';
import { AuthKeys, loadAuthConfig } from '../../src/auth/auth-config.js';
import { AuthRequests, type OwnedRequest } from '../../src/auth/auth-requests.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from '../../src/auth/auth-store.js';
import type { AuthDelivery } from '../../src/auth/delivery.js';
import { PasswordHasher } from '../../src/auth/password-hasher.js';
import { DirectRegistrationDto } from '../../src/auth/registration.dto.js';
import { RegistrationService } from '../../src/auth/registration.service.js';
import { RegistrationGuard, type AuthHttpRequest } from '../../src/auth/registration.controller.js';
import { ConfigValidationError } from '../../src/config/env.js';

const secret = randomBytes(32).toString('base64url');
const base = { NODE_ENV: 'test', AUTH_DELIVERY_MODE: 'disabled', AUTH_HMAC_ACTIVE_KEY_ID: 'v1',
  AUTH_HMAC_KEYS: JSON.stringify({ v1: secret }) };

describe('免验证码注册开关', () => {
  it('默认关闭；仅 development/test 显式启用才开启', () => {
    expect(loadAuthConfig({ NODE_ENV: 'test' }).directRegistration).toBe(false);
    expect(loadAuthConfig(base).directRegistration).toBe(false);
    expect(loadAuthConfig({ ...base, AUTH_DIRECT_REGISTRATION: 'enabled' }).directRegistration).toBe(true);
    expect(loadAuthConfig({ ...base, NODE_ENV: 'development', AUTH_DIRECT_REGISTRATION: 'enabled' }).directRegistration).toBe(true);
    expect(loadAuthConfig({ ...base, AUTH_DIRECT_REGISTRATION: 'disabled' }).directRegistration).toBe(false);
  });
  it('production、环境缺省、非法值及缺少密钥环都失败关闭', () => {
    for (const change of [
      { NODE_ENV: 'production', AUTH_DIRECT_REGISTRATION: 'enabled' },
      { NODE_ENV: undefined, AUTH_DIRECT_REGISTRATION: 'enabled' },
      { NODE_ENV: '', AUTH_DIRECT_REGISTRATION: 'enabled' },
      { AUTH_DIRECT_REGISTRATION: 'true' },
      { AUTH_DIRECT_REGISTRATION: 'enabled', AUTH_HMAC_KEYS: undefined },
      { AUTH_DIRECT_REGISTRATION: 'enabled', AUTH_HMAC_ACTIVE_KEY_ID: '' },
    ]) {
      expect(() => loadAuthConfig({ ...base, ...change })).toThrow(ConfigValidationError);
    }
    const error = (() => { try { loadAuthConfig({ ...base, AUTH_DIRECT_REGISTRATION: 'true' }); return null; }
      catch (caught) { return caught as Error; } })();
    expect(error?.message).not.toContain(secret);
  });
  it('关闭开关时仍允许既有空密钥环启动', () => {
    expect(loadAuthConfig({ NODE_ENV: 'production' }).keys.size).toBe(0);
  });
});

describe('免验证码注册 DTO', () => {
  const body = { account: ' Student_7 ', password: 'Z7!kP2' };
  const check = (input: object) =>
    validate(plainToInstance(DirectRegistrationDto, input), { whitelist: true, forbidNonWhitelisted: true });

  it('只接受规范账号与密码，任何伪造绕过字段都被拒绝', async () => {
    expect(await check(body)).toHaveLength(0);
    expect(plainToInstance(DirectRegistrationDto, body).account).toBe('student_7');
    for (const extra of [
      { challengeId: 'c'.repeat(32) }, { code: '001234' }, { contactType: 'email' },
      { contact: 'a@example.com' }, { role: 'admin' }, { userId: 'victim' },
      { enabled: true }, { verifiedAt: new Date().toISOString() },
      { directRegistration: true }, { skipVerification: true },
    ]) expect((await check({ ...body, ...extra })).length).toBeGreaterThan(0);
  });
  it('非法账号、弱密码与错误类型被拒绝', async () => {
    for (const change of [
      { account: 'abc' }, { account: 'a'.repeat(33) }, { account: ['student'] },
      { password: '123456' }, { password: 'student_7' }, { password: null }, { password: 123456 },
    ]) expect((await check({ ...body, ...change })).length).toBeGreaterThan(0);
  });
});

const now = new Date('2026-11-02T00:00:00.000Z');
const input = { account: 'student_7', password: 'Z7!kP2' };
const key = 'k'.repeat(32);

function fixture() {
  const keys = new AuthKeys({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const row: AuthRequest = { id: 'a'.repeat(32), keyHash: 'b'.repeat(64), operation: 'register_direct', keyId: 'v1',
    fingerprint: 'f'.repeat(64), state: 'pending', ownerToken: 'd'.repeat(32), leaseUntil: new Date(now.getTime() + 30000),
    statusCode: null, resultCode: null, result: null, challengeId: null, userId: null, createdAt: now,
    expiresAt: new Date(now.getTime() + 86400000) };
  const owned: OwnedRequest = { row, owner: row.ownerToken, fresh: true };
  const events: { name: string; transaction: number }[] = [];
  let transactionCount = 0;
  let activeTransaction = 0;
  const db = {
    user: { create: jest.fn(async (_args: unknown) => {
      events.push({ name: 'user.create', transaction: activeTransaction });
      return { id: 'e'.repeat(32) };
    }) },
    authChallenge: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    authRequest: { update: jest.fn(async () => row) },
    category: { createMany: jest.fn(async (_args: unknown) => ({ count: 10 })) },
  };
  const tx = db as unknown as AuthTransaction;
  const store = { transaction: async <T>(work: (value: AuthTransaction) => Promise<T>): Promise<T> => {
    activeTransaction = ++transactionCount;
    return work(tx);
  } } as AuthStore;
  const requests = { claim: jest.fn<AuthRequests['claim']>().mockResolvedValue({ owned }),
    lock: jest.fn<AuthRequests['lock']>().mockResolvedValue(row),
    finish: jest.fn<AuthRequests['finish']>().mockImplementation(async () => {
      events.push({ name: 'finish', transaction: activeTransaction });
    }) };
  const rates = { lockTarget: jest.fn<AuthRateLimiter['lockTarget']>().mockResolvedValue(['bucket']),
    send: jest.fn<AuthRateLimiter['send']>().mockResolvedValue(undefined), verify: jest.fn<AuthRateLimiter['verify']>().mockResolvedValue(undefined) };
  const hasher = { hash: jest.fn<PasswordHasher['hash']>().mockResolvedValue('hash-record-fixture') };
  const delivery = { deliver: jest.fn<AuthDelivery['deliver']>().mockResolvedValue(undefined) };
  const service = new RegistrationService(store, keys, rates as unknown as AuthRateLimiter,
    requests as unknown as AuthRequests, hasher as unknown as PasswordHasher, delivery, () => now);
  return { service, db, tx, requests, rates, hasher, owned, store, events, get transactionCount() { return transactionCount; } };
}

describe('免验证码注册服务', () => {
  it('同一事务创建普通用户、预置分类与成功回执，不接触联系方式或挑战', async () => {
    const f = fixture();
    expect(await f.service.registerDirect(input, key)).toEqual({ registered: true });
    expect(f.requests.claim).toHaveBeenCalledWith(f.tx, key, 'register_direct', [input.account, input.password], now);
    expect(f.rates.lockTarget).toHaveBeenCalledWith(f.tx, 'account', input.account);
    expect(f.rates.verify).toHaveBeenCalledTimes(1);
    expect(f.db.user.create).toHaveBeenCalledWith({ data: {
      id: expect.any(String), account: input.account, passwordHash: 'hash-record-fixture',
    } });
    expect(JSON.stringify(f.db.user.create.mock.calls[0]![0])).not.toContain('contacts');
    expect(f.db.authChallenge.create).not.toHaveBeenCalled();
    expect(f.db.authChallenge.update).not.toHaveBeenCalled();
    expect(f.db.category.createMany).toHaveBeenCalledTimes(1);
    const preset = (f.db.category.createMany.mock.calls[0]![0] as { data: {
      userId: string; name: string; direction: string; isPreset: boolean }[] }).data;
    expect(preset).toHaveLength(10);
    expect(preset.every(category => category.userId === 'e'.repeat(32) && category.isPreset)).toBe(true);
    expect(preset.filter(category => category.direction === 'income').map(category => category.name)).toContain('退款');
    expect(f.requests.finish).toHaveBeenCalledWith(f.tx, f.owned, { status: 201, data: { registered: true } }, 'e'.repeat(32));
    const create = f.events.find((event) => event.name === 'user.create');
    const finish = f.events.find((event) => event.name === 'finish');
    expect(create?.transaction).toBe(finish?.transaction);
    expect(create?.transaction).toBe(2);
    expect(f.transactionCount).toBe(2);
  });
  it('预置分类写入失败时注册不产生成功回执，异常向上冒泡由事务回滚', async () => {
    const f = fixture();
    f.db.category.createMany.mockRejectedValueOnce(new Error('injected preset failure'));
    await expect(f.service.registerDirect(input, key)).rejects.toThrow('injected preset failure');
    expect(f.requests.finish).not.toHaveBeenCalledWith(f.tx, f.owned,
      expect.objectContaining({ status: 201 }), expect.anything());
  });
  it('原请求回放不再次派生、扣预算或建用户', async () => {
    const f = fixture();
    f.requests.claim.mockResolvedValueOnce({ replay: { status: 201, data: { registered: true } } });
    expect(await f.service.registerDirect(input, key)).toEqual({ registered: true });
    expect(f.hasher.hash).not.toHaveBeenCalled();
    expect(f.rates.verify).not.toHaveBeenCalled();
    expect(f.db.user.create).not.toHaveBeenCalled();
  });
  it('过期执行权接管不再扣账号预算', async () => {
    const f = fixture();
    f.owned.fresh = false;
    expect(await f.service.registerDirect(input, key)).toEqual({ registered: true });
    expect(f.rates.verify).not.toHaveBeenCalled();
  });
  it('密码派生失败返回 503 且不建用户', async () => {
    const f = fixture();
    f.hasher.hash.mockRejectedValue(new Error('private-engine-marker'));
    await expect(f.service.registerDirect(input, key)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.user.create).not.toHaveBeenCalled();
    expect(f.requests.finish).toHaveBeenCalledWith(f.tx, f.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
  });
  it('唯一冲突返回 409，未知提交不伪报失败或成功', async () => {
    const duplicate = fixture();
    duplicate.db.user.create.mockRejectedValue(new AuthDatabaseFailure(true));
    await expect(duplicate.service.registerDirect(input, key)).rejects.toMatchObject({ code: 'REGISTRATION_UNAVAILABLE' });
    expect(duplicate.requests.finish).toHaveBeenCalledWith(duplicate.tx, duplicate.owned, { status: 409, problem: 'REGISTRATION_UNAVAILABLE' });
    const unknown = fixture();
    unknown.db.user.create.mockRejectedValue(new AuthDatabaseFailure(false));
    await expect(unknown.service.registerDirect(input, key)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(unknown.requests.finish).not.toHaveBeenCalled();
  });
});

describe('服务端独立判断环境例外', () => {
  const request = (): AuthHttpRequest => ({ url: '/auth/dev-registration', socket: { remoteAddress: '127.0.0.1' }, body: {} });

  it('开关关闭返回 404；开启时不受禁用投递阻断且仍计来源预算', async () => {
    const rates = { source: jest.fn(async (_ip: string) => {}) };
    const closed = new RegistrationGuard({ mode: 'disabled', activeKeyId: '', keys: new Map() }, rates as unknown as AuthRateLimiter);
    await expect(closed.checkDirectRequest(request())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const open = new RegistrationGuard({ mode: 'disabled', directRegistration: true, activeKeyId: 'v1',
      keys: new Map([['v1', randomBytes(32)]]) }, rates as unknown as AuthRateLimiter);
    expect(await open.checkDirectRequest(request())).toBe(true);
    expect(rates.source).toHaveBeenCalledWith('127.0.0.1');
  });
  it('不可信来源 IP 同样失败关闭', async () => {
    const rates = { source: jest.fn(async (_ip: string) => {}) };
    const guard = new RegistrationGuard({ mode: 'disabled', directRegistration: true, activeKeyId: 'v1',
      keys: new Map([['v1', randomBytes(32)]]) }, rates as unknown as AuthRateLimiter);
    const bad = request();
    bad.socket.remoteAddress = 'not-an-ip';
    await expect(guard.checkDirectRequest(bad)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});
