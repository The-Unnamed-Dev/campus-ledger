import { jest } from '@jest/globals';
import { PasswordChangeService } from '../../src/auth/password-change.service.js';
import type { AuthTransaction, AuthStore } from '../../src/auth/auth-store.js';
import type { AuthRequests } from '../../src/auth/auth-requests.js';
import type { SessionService } from '../../src/auth/session.service.js';
import type { PasswordHasher } from '../../src/auth/password-hasher.js';
import type { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import type { SecurityNotification } from '../../src/auth/security-notification.js';

const now = new Date('2026-11-05T00:00:00Z');
const identity = { userId: 'a'.repeat(32), sessionId: 'b'.repeat(32) };
const owned = { row: { id: 'c'.repeat(32) }, owner: 'd'.repeat(32), fresh: true };

function fixture() {
  const user = { id: identity.userId, account: 'student_7', enabled: true, securityVersion: 1, passwordHash: 'old-hash' };
  const db = {
    user: { findUniqueOrThrow: jest.fn(async () => ({ ...user })), update: jest.fn(async () => ({})) },
    authSession: { updateMany: jest.fn(async () => ({ count: 1 })) },
    authChallenge: { updateMany: jest.fn(async () => ({ count: 1 })) },
    authRequest: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })), findUnique: jest.fn(async () => null as null | Record<string, unknown>) },
    authRateEvent: { deleteMany: jest.fn(async () => ({ count: 1 })), updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const store = { transaction: async <T>(f: (tx: AuthTransaction) => Promise<T>) => f(db as unknown as AuthTransaction) } as AuthStore;
  const requests = { claim: jest.fn(async () => ({ owned })), lock: jest.fn(async () => ({})), finish: jest.fn(async () => {}) };
  const sessions = { authorizeWrite: jest.fn(async () => identity) };
  const hasher = { verify: jest.fn(async () => true), hash: jest.fn(async () => 'new-hash') };
  const service = new PasswordChangeService(store, requests as unknown as AuthRequests, sessions as unknown as SessionService,
    hasher as unknown as PasswordHasher, { enqueue: async () => {} } as unknown as SecurityNotification,
    { lockAccount: async () => ['bucket'], reserveChange: async () => owned.row.id } as unknown as AuthRateLimiter, () => now);
  return { service, user, db, requests, sessions, hasher };
}

describe('密码修改', () => {
  it('正确旧密码更新版本并撤销全部会话及未完成重置授权', async () => {
    const f = fixture();
    await expect(f.service.change(identity, 'old password', 'new strong password', 'x'.repeat(32))).resolves.toEqual({ changed: true });
    expect(f.sessions.authorizeWrite).toHaveBeenCalledTimes(2);
    expect(f.db.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { passwordHash: 'new-hash', securityVersion: { increment: 1 } } }));
    expect(f.db.authSession.updateMany).toHaveBeenCalledWith({ where: { userId: identity.userId, revokedAt: null }, data: { revokedAt: now } });
    expect(f.db.authChallenge.updateMany).toHaveBeenCalledTimes(1);
    expect(f.requests.finish).toHaveBeenCalledWith(expect.anything(), owned, expect.objectContaining({ data: { changed: true } }), identity.userId);
  });
  it('旧密码错误不写入密码或撤销会话', async () => {
    const f = fixture(); f.hasher.verify.mockResolvedValue(false);
    await expect(f.service.change(identity, 'old password', 'new strong password', 'x'.repeat(32))).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(f.db.user.update).not.toHaveBeenCalled(); expect(f.db.authSession.updateMany).not.toHaveBeenCalled();
  });
  it('验密之后安全版本变化时不覆盖新密码', async () => {
    const f = fixture(); f.hasher.hash.mockImplementation(async () => { f.user.securityVersion++; return 'new-hash'; });
    await expect(f.service.change(identity, 'old password', 'new strong password', 'x'.repeat(32))).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(f.db.user.update).not.toHaveBeenCalled();
  });
  it('非法新密码不派生也不写入', async () => {
    const f = fixture();
    await expect(f.service.change(identity, 'old password', '123456', 'x'.repeat(32))).rejects.toThrow();
    expect(f.hasher.hash).not.toHaveBeenCalled(); expect(f.db.user.update).not.toHaveBeenCalled();
  });
  it('回执只允许同一用户在有效期内确认成功', async () => {
    const f = fixture();
    f.db.authRequest.findUnique.mockResolvedValue({ userId: identity.userId, operation: 'change_password',
      expiresAt: new Date(now.getTime() + 1), state: 'succeeded' });
    await expect(f.service.receipt(identity, 'x'.repeat(32))).resolves.toEqual({ changed: true });
    await expect(f.service.receipt({ ...identity, userId: 'f'.repeat(32) }, 'x'.repeat(32))).rejects.toMatchObject({ status: 404 });
    f.db.authRequest.findUnique.mockResolvedValue({ userId: identity.userId, operation: 'change_password', expiresAt: now, state: 'succeeded' });
    await expect(f.service.receipt(identity, 'x'.repeat(32))).rejects.toMatchObject({ status: 404 });
  });

  it('处理中返回 409，不属于本人的标识与过期回执均不泄漏', async () => {
    const f = fixture();
    f.db.authRequest.findUnique.mockResolvedValue({ userId: identity.userId, operation: 'change_password',
      expiresAt: new Date(now.getTime() + 1000), leaseUntil: new Date(now.getTime() + 100), state: 'pending' });
    await expect(f.service.receipt(identity, 'x'.repeat(32))).rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    await expect(f.service.receipt({ ...identity, userId: 'f'.repeat(32) }, 'x'.repeat(32))).rejects.toMatchObject({ status: 404 });
    f.db.authRequest.findUnique.mockResolvedValue({ userId: identity.userId, operation: 'change_password',
      expiresAt: new Date(now.getTime() + 1000), leaseUntil: now, state: 'pending' });
    await expect(f.service.receipt(identity, 'x'.repeat(32))).rejects.toMatchObject({ status: 404 });
  });
});
