import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { AuthKeys } from '../../src/auth/auth-config.js';
import { PasswordResetService } from '../../src/auth/password-reset.service.js';
import type { AuthStore, AuthTransaction } from '../../src/auth/auth-store.js';
import type { AuthRequests } from '../../src/auth/auth-requests.js';
import type { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import type { PasswordHasher } from '../../src/auth/password-hasher.js';
import type { AuthDelivery } from '../../src/auth/delivery.js';
import type { SecurityNotification } from '../../src/auth/security-notification.js';

const now = new Date('2026-11-05T00:00:00Z');
const secret = randomBytes(32).toString('base64url');
const id = 'a'.repeat(32), userId = 'b'.repeat(32);
const owned = { row: { id: 'c'.repeat(32) }, owner: 'd'.repeat(32), fresh: true };
const form = { challengeId: id, secret, password: 'new secure password' };

function fixture() {
  const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const challenge = { id, userId, account: 'student_7', contactType: 'email', contact: 'u@example.com', keyId: 'v1',
    purpose: 'password_reset', state: 'active', failedAttempts: 0, expiresAt: new Date(now.getTime() + 900000),
    secretDigest: keys.digest('v1', 'challenge', ['password_reset', id, 'student_7', 'email', 'u@example.com', secret]) };
  const user = { id: userId, account: 'student_7', enabled: true, securityVersion: 1, passwordHash: 'old-hash' };
  const db = {
    $queryRawUnsafe: jest.fn(async () => []),
    authChallenge: { findUnique: jest.fn(async () => ({ ...challenge })), update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })) },
    user: { findUnique: jest.fn(async () => ({ ...user })), update: jest.fn(async () => ({})) },
    userContact: { findFirst: jest.fn(async () => ({ userId })) },
    authSession: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const requests = { claim: jest.fn(async () => ({ owned })), lock: jest.fn(async () => ({})), finish: jest.fn(async () => {}) };
  const rates = { lockTarget: jest.fn(async () => ['bucket']), verify: jest.fn(async () => {}) };
  const hasher = { hash: jest.fn(async () => 'new-hash') };
  const notifications = { enqueue: jest.fn(async () => {}) };
  const store = { transaction: async <T>(f: (tx: AuthTransaction) => Promise<T>) => f(db as unknown as AuthTransaction) } as AuthStore;
  const service = new PasswordResetService(store, keys, rates as unknown as AuthRateLimiter,
    requests as unknown as AuthRequests, hasher as unknown as PasswordHasher,
    notifications as unknown as SecurityNotification, {} as AuthDelivery, () => now, 'https://example.test/reset');
  return { service, challenge, user, db, requests, hasher, notifications };
}

describe('重置密码', () => {
  it('有效单次授权更新密码、撤销会话并记录通知', async () => {
    const f = fixture();
    await expect(f.service.reset(form, 'k'.repeat(32))).resolves.toEqual({ reset: true });
    expect(f.db.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: userId },
      data: { passwordHash: 'new-hash', securityVersion: { increment: 1 } } }));
    expect(f.db.authChallenge.update).toHaveBeenCalledWith({ where: { id }, data: { state: 'consumed', consumedAt: now } });
    expect(f.db.authSession.updateMany).toHaveBeenCalledWith({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    expect(f.notifications.enqueue).toHaveBeenCalledTimes(1);
  });
  it.each(['expired', 'consumed', 'wrong-purpose', 'wrong-secret'])('拒绝无效授权：%s', async (reason) => {
    const f = fixture();
    if (reason === 'expired') f.challenge.expiresAt = now;
    if (reason === 'consumed') f.challenge.state = 'consumed';
    if (reason === 'wrong-purpose') f.challenge.purpose = 'registration';
    const input = reason === 'wrong-secret' ? { ...form, secret: 'A'.repeat(43) } : form;
    await expect(f.service.reset(input, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
    expect(f.db.user.update).not.toHaveBeenCalled(); expect(f.db.authSession.updateMany).not.toHaveBeenCalled();
  });
  it('第五次错误秘密锁定挑战，错误计数在返回前提交', async () => {
    const f = fixture(); f.challenge.failedAttempts = 4;
    await expect(f.service.reset({ ...form, secret: 'A'.repeat(43) }, 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
    expect(f.db.authChallenge.update).toHaveBeenCalledWith({ where: { id }, data: { failedAttempts: 5, state: 'locked' } });
    expect(f.requests.finish).toHaveBeenCalled();
  });
  it('派生期间安全版本变化，不覆盖另一个操作的结果', async () => {
    const f = fixture();
    f.hasher.hash.mockImplementation(async () => { f.user.securityVersion++; return 'new-hash'; });
    await expect(f.service.reset(form, 'k'.repeat(32))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
    expect(f.db.user.update).not.toHaveBeenCalled();
  });
  it('未启用重置时对申请和消费均返回 503', async () => {
    const f = fixture();
    const disabled = new PasswordResetService({} as AuthStore, {} as AuthKeys, {} as AuthRateLimiter,
      {} as AuthRequests, {} as PasswordHasher, {} as SecurityNotification, {} as AuthDelivery, () => now, null);
    await expect(disabled.issue({ account: 'student_7', contact: 'u@example.com', contactType: 'email' }, 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(disabled.reset(form, 'k'.repeat(32))).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.user.update).not.toHaveBeenCalled();
  });
});
