import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { AuthChallenge, AuthRequest } from '../../src/generated/prisma/client.js';
import { AuthKeys } from '../../src/auth/auth-config.js';
import { AuthRequests, type OwnedRequest } from '../../src/auth/auth-requests.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from '../../src/auth/auth-store.js';
import type { AuthDelivery } from '../../src/auth/delivery.js';
import { PasswordHasher } from '../../src/auth/password-hasher.js';
import { RegistrationService } from '../../src/auth/registration.service.js';

const now = new Date('2026-11-02T00:00:00.000Z');
const input = { account: 'student_7', password: 'Z7!kP2', contactType: 'email' as const,
  contact: 'a@example.com', challengeId: 'c'.repeat(32), code: '001234' };

function fixture(changes: Partial<AuthChallenge> = {}) {
  const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const challenge: AuthChallenge = { id: input.challengeId, account: input.account, purpose: 'registration',
    contactType: 'email', contact: input.contact, keyId: 'v1', secretDigest: keys.digest('v1', 'challenge', [
      'registration', input.challengeId, input.account, input.contactType, input.contact, input.code,
    ]), state: 'active', failedAttempts: 0, createdAt: now, expiresAt: new Date(now.getTime() + 300000),
    activationDeadline: new Date(now.getTime() + 10000), consumedAt: null, userId: null, ...changes };
  const row: AuthRequest = { id: 'a'.repeat(32), keyHash: 'b'.repeat(64), operation: 'register', keyId: 'v1',
    fingerprint: 'f'.repeat(64), state: 'pending', ownerToken: 'd'.repeat(32), leaseUntil: new Date(now.getTime() + 30000),
    statusCode: null, resultCode: null, result: null, challengeId: input.challengeId, userId: null, createdAt: now,
    expiresAt: new Date(now.getTime() + 86400000) };
  const owned: OwnedRequest = { row, owner: row.ownerToken, fresh: true };
  const db = { $queryRaw: jest.fn(async () => []),
    authChallenge: { create: jest.fn(async (_args: unknown) => challenge),
      findUnique: jest.fn<() => Promise<AuthChallenge | null>>().mockResolvedValue(challenge),
      findUniqueOrThrow: jest.fn(async () => challenge), update: jest.fn(async (_args: unknown) => challenge),
      updateMany: jest.fn(async (_args: unknown) => ({ count: 1 })) },
    authRequest: { update: jest.fn(async () => row) },
    user: { create: jest.fn(async (_args: unknown) => ({ id: 'e'.repeat(32) })) },
    category: { createMany: jest.fn(async (_args: unknown) => ({ count: 10 })) } };
  const tx = db as unknown as AuthTransaction;
  const store = { transaction: async <T>(work: (value: AuthTransaction) => Promise<T>): Promise<T> => work(tx) } as AuthStore;
  const requests = { claim: jest.fn<AuthRequests['claim']>().mockResolvedValue({ owned }),
    lock: jest.fn<AuthRequests['lock']>().mockResolvedValue(row), finish: jest.fn<AuthRequests['finish']>().mockResolvedValue(undefined) };
  const rates = { lockTarget: jest.fn<AuthRateLimiter['lockTarget']>().mockResolvedValue(['bucket']),
    send: jest.fn<AuthRateLimiter['send']>().mockResolvedValue(undefined), verify: jest.fn<AuthRateLimiter['verify']>().mockResolvedValue(undefined) };
  const hasher = { hash: jest.fn<PasswordHasher['hash']>().mockResolvedValue('hash-record-fixture') };
  const delivery = { deliver: jest.fn<AuthDelivery['deliver']>().mockResolvedValue(undefined) };
  const service = new RegistrationService(store, keys, rates as unknown as AuthRateLimiter,
    requests as unknown as AuthRequests, hasher as unknown as PasswordHasher, delivery, () => now);
  return { service, keys, db, tx, requests, rates, hasher, delivery, challenge, owned, store };
}

describe('注册授权、派生与提交边界', () => {
  it('有效授权只创建普通用户，消费与回执在最终事务完成', async () => {
    const f = fixture();
    expect(await f.service.register(input, 'k'.repeat(32))).toEqual({ registered: true });
    expect(f.db.user.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ account: input.account, passwordHash: 'hash-record-fixture' }) }));
    expect(f.db.category.createMany).toHaveBeenCalledTimes(1);
    expect(f.db.authChallenge.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'consumed' }) }));
    expect(f.requests.finish).toHaveBeenCalledWith(f.tx, f.owned, { status: 201, data: { registered: true } }, 'e'.repeat(32));
  });
  it.each<Partial<AuthChallenge>>([
    { state: 'pending' }, { state: 'consumed' }, { purpose: 'password_reset' }, { account: 'other_user' },
    { contactType: 'phone' }, { contact: 'other@example.com' }, { failedAttempts: 5 }, { expiresAt: now },
  ])('无效授权在派生前统一拒绝（场景 %#）', async (changes) => {
    const f = fixture(changes);
    await expect(f.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
    expect(f.hasher.hash).not.toHaveBeenCalled(); expect(f.db.user.create).not.toHaveBeenCalled();
    expect(f.requests.finish).toHaveBeenCalledWith(f.tx, f.owned, { status: 400, problem: 'CHALLENGE_INVALID' });
  });
  it('挑战不存在时同样不泄漏账号或进行密码派生', async () => {
    const f = fixture(); f.db.authChallenge.findUnique.mockResolvedValue(null);
    await expect(f.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
    expect(f.db.user.create).not.toHaveBeenCalled(); expect(f.hasher.hash).not.toHaveBeenCalled();
  });
  it('错误秘密持久化错误次数，第五次进入锁定；不抛错回滚该计数', async () => {
    for (const failedAttempts of [0, 4]) {
      const f = fixture({ failedAttempts });
      await expect(f.service.register({ ...input, code: '654321' }, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
      expect(f.db.authChallenge.update).toHaveBeenCalledWith(expect.objectContaining({ data: {
        failedAttempts: failedAttempts + 1, ...(failedAttempts === 4 ? { state: 'locked' } : {}),
      } }));
      expect(f.db.user.create).not.toHaveBeenCalled(); expect(f.hasher.hash).not.toHaveBeenCalled();
    }
  });
  it('重放不再次派生或记预算，过期执行权接管也不再次扣目标预算', async () => {
    const f = fixture();
    f.requests.claim.mockResolvedValueOnce({ replay: { status: 201, data: { registered: true } } });
    expect(await f.service.register(input, 'k'.repeat(32))).toEqual({ registered: true });
    expect(f.hasher.hash).not.toHaveBeenCalled(); expect(f.rates.verify).not.toHaveBeenCalled();
    f.owned.fresh = false;
    expect(await f.service.register(input, 'k'.repeat(32))).toEqual({ registered: true });
    expect(f.rates.verify).not.toHaveBeenCalled();
  });
  it('派生后重查状态和秘密，已替换或改动秘密的挑战不能建用户', async () => {
    for (const change of [{ state: 'superseded' as const }, { secretDigest: '0'.repeat(64) }]) {
      const f = fixture();
      f.hasher.hash.mockImplementation(async () => { Object.assign(f.challenge, change); return 'hash-record-fixture'; });
      await expect(f.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
      expect(f.hasher.hash).toHaveBeenCalledTimes(1); expect(f.db.user.create).not.toHaveBeenCalled();
    }
  });
  it('密码派生失败、唯一冲突与未知提交有各自明确结果', async () => {
    const capacity = fixture(); capacity.hasher.hash.mockRejectedValue(new Error('private-engine-marker'));
    await expect(capacity.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(capacity.db.user.create).not.toHaveBeenCalled();
    expect(capacity.requests.finish).toHaveBeenCalledWith(capacity.tx, capacity.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
    const duplicate = fixture(); duplicate.db.user.create.mockRejectedValue(new AuthDatabaseFailure(true));
    await expect(duplicate.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'REGISTRATION_UNAVAILABLE' });
    expect(duplicate.requests.finish).toHaveBeenCalledWith(duplicate.tx, duplicate.owned, { status: 409, problem: 'REGISTRATION_UNAVAILABLE' });
    const unknown = fixture(); unknown.db.user.create.mockRejectedValue(new AuthDatabaseFailure(false));
    await expect(unknown.service.register(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(unknown.requests.finish).not.toHaveBeenCalled();
  });
});

describe('投递激活与安全回放', () => {
  it('发码只保存绑定摘要，投递完成后激活并返回最小事实', async () => {
    const f = fixture({ state: 'pending' });
    const result = await f.service.issue(input, 'k'.repeat(32));
    const message = f.delivery.deliver.mock.calls[0]![0];
    expect(result).toEqual({ challengeId: message.challengeId, expiresAt: f.challenge.expiresAt.toISOString(), retryAfterSeconds: 60 });
    expect(f.db.authChallenge.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      secretDigest: f.keys.digest('v1', 'challenge', ['registration', message.challengeId, input.account, input.contactType, input.contact, message.code]),
    }) }));
    expect(f.db.authChallenge.update).toHaveBeenCalledWith(expect.objectContaining({ data: { state: 'active' } }));
    expect(f.db.user.create).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('code');
  });
  it('原回执存在时只回放，不再次投递或扣发送预算', async () => {
    const f = fixture();
    const data = { challengeId: input.challengeId, expiresAt: f.challenge.expiresAt.toISOString(), retryAfterSeconds: 60 };
    f.requests.claim.mockResolvedValueOnce({ replay: { status: 202, data } });
    expect(await f.service.issue(input, 'k'.repeat(32))).toEqual(data);
    expect(f.delivery.deliver).not.toHaveBeenCalled(); expect(f.rates.send).not.toHaveBeenCalled();
  });
  it('投递失败只终止自己的待投递挑战，不能使旧挑战失效', async () => {
    const f = fixture({ state: 'pending' });
    f.delivery.deliver.mockRejectedValue(new Error('private-provider-marker'));
    await expect(f.service.issue(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.authChallenge.updateMany).toHaveBeenCalledTimes(1);
    expect(f.db.authChallenge.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'pending' }), data: { state: 'failed' } }));
    expect(f.db.authChallenge.update).not.toHaveBeenCalled();
  });
  it.each<Partial<AuthChallenge>>([{ state: 'failed' }, { state: 'pending', activationDeadline: now }])('迟到投递不能复活已终止挑战（场景 %#）', async (change) => {
    const f = fixture(change);
    await expect(f.service.issue(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.authChallenge.update).not.toHaveBeenCalled();
    expect(f.requests.finish).toHaveBeenCalledWith(f.tx, f.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
  });
});
