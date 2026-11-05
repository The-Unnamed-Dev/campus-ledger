import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { AuthRequest } from '../../src/generated/prisma/client.js';
import { AuthKeys, sha256 } from '../../src/auth/auth-config.js';
import { AuthRequests, publicResult } from '../../src/auth/auth-requests.js';
import type { AuthTransaction } from '../../src/auth/auth-store.js';

const now = new Date('2026-11-02T00:00:00.000Z');
const requestId = 'k'.repeat(32), semantic = ['student_7', 'Z7!kP2', 'email', 'a@example.com'];
function fixture(changes: Partial<AuthRequest> = {}) {
  const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const row: AuthRequest = { id: 'a'.repeat(32), keyHash: sha256(requestId), operation: 'register', keyId: 'v1',
    fingerprint: keys.digest('v1', 'request', ['register', ...semantic]), state: 'succeeded', ownerToken: 'b'.repeat(32),
    leaseUntil: new Date(now.getTime() + 10000), statusCode: 201, resultCode: null, result: { registered: true },
    challengeId: 'c'.repeat(32), userId: null, createdAt: now, expiresAt: new Date(now.getTime() + 86400000), ...changes };
  const db = { $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []),
    authRequest: { findUniqueOrThrow: jest.fn(async () => row), update: jest.fn(async () => row), updateMany: jest.fn(async () => ({ count: 1 })) },
    authChallenge: { updateMany: jest.fn(async () => ({ count: 1 })) } };
  return { row, db, tx: db as unknown as AuthTransaction, requests: new AuthRequests(keys), keys };
}

describe('请求回执、过期及执行权', () => {
  it('相同语义只回放最小成功事实，不回送持久化附带字段', async () => {
    const { requests, tx } = fixture({ result: { registered: true, password: 'private-marker', contact: 'a@example.com' } });
    const claim = await requests.claim(tx, requestId, 'register', semantic, now);
    expect(claim).toEqual({ replay: { status: 201, data: { registered: true } } });
  });
  it('不同语义或不同操作复用同一标识都拒绝，不能变更旧请求', async () => {
    const { requests, tx, db } = fixture();
    await expect(requests.claim(tx, requestId, 'register', [...semantic, 'changed'], now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(requests.claim(tx, requestId, 'issue_registration', semantic, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(db.authRequest.update).not.toHaveBeenCalled();
  });
  it('回执边界到期后拒绝，且不需要恢复已退休的旧密钥', async () => {
    const { requests, tx } = fixture({ expiresAt: now, keyId: 'retired' });
    await expect(requests.claim(tx, requestId, 'register', semantic, now)).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
  });
  it('仍有执行者时返回处理中，过期的注册请求可接管但不作为新预算', async () => {
    const f = fixture({ state: 'pending' });
    await expect(f.requests.claim(f.tx, requestId, 'register', semantic, now)).rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    f.row.leaseUntil = now;
    const claim = await f.requests.claim(f.tx, requestId, 'register', semantic, now);
    expect('owned' in claim).toBe(true);
    expect('owned' in claim && claim.owned.fresh).toBe(false);
    expect(f.db.authRequest.update).toHaveBeenCalled();
  });
  it('过期的待投递操作终止，绝不重新取得投递资格', async () => {
    const f = fixture({ operation: 'issue_registration', state: 'pending', leaseUntil: now });
    f.row.fingerprint = f.keys.digest('v1', 'request', ['issue_registration', ...semantic]);
    const claim = await f.requests.claim(f.tx, requestId, 'issue_registration', semantic, now);
    expect(claim).toEqual({ replay: { status: 503, problem: 'SERVICE_UNAVAILABLE' } });
    expect(f.db.authChallenge.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { state: 'failed' } }));
  });
  it('发码成功回执只回放定位与期限，无效形状失败关闭', async () => {
    const f = fixture({ operation: 'issue_registration', result: { challengeId: 'c'.repeat(32), expiresAt: now.toISOString(), code: '001234' } });
    f.row.fingerprint = f.keys.digest('v1', 'request', ['issue_registration', ...semantic]);
    const claim = await f.requests.claim(f.tx, requestId, 'issue_registration', semantic, now);
    expect(claim).toEqual({ replay: { status: 202, data: { challengeId: 'c'.repeat(32), expiresAt: now.toISOString(), retryAfterSeconds: 60 } } });
    for (const result of [null, { challengeId: 'bad', expiresAt: now.toISOString() }, { challengeId: 'c'.repeat(32), expiresAt: 'bad' }]) {
      f.row.result = result;
      await expect(f.requests.claim(f.tx, requestId, 'issue_registration', semantic, now)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
  });
  it('错误回执只能包含允许的码与有限等待秒数', async () => {
    const f = fixture({ state: 'failed', resultCode: 'RATE_LIMITED', result: { retryAfterSeconds: 60 } });
    expect(await f.requests.claim(f.tx, requestId, 'register', semantic, now)).toEqual({
      replay: { status: 429, problem: 'RATE_LIMITED', retryAfterSeconds: 60 },
    });
    f.row.result = { retryAfterSeconds: 'private-marker' };
    expect(await f.requests.claim(f.tx, requestId, 'register', semantic, now)).toEqual({ replay: { status: 429, problem: 'RATE_LIMITED' } });
    for (const code of [null, 'constructor', 'PRIVATE_CODE']) {
      f.row.resultCode = code;
      await expect(f.requests.claim(f.tx, requestId, 'register', semantic, now)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
  });
  it('执行权变更、已完成或更新未命中时不能记录成功', async () => {
    const f = fixture({ state: 'pending' });
    const owned = { row: f.row, owner: f.row.ownerToken, fresh: true };
    expect(await f.requests.lock(f.tx, owned)).toBe(f.row);
    await expect(f.requests.lock(f.tx, { ...owned, owner: 'different-owner' })).rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    f.row.state = 'succeeded';
    await expect(f.requests.lock(f.tx, owned)).rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    f.db.authRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.requests.finish(f.tx, owned, { status: 201, data: { registered: true } }, 'd'.repeat(32)))
      .rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
  });
  it('公开结果不能把错误或未知结果伪装为成功', () => {
    expect(publicResult({ status: 201, data: { registered: true } })).toEqual({ registered: true });
    expect(() => publicResult({ status: 503, problem: 'SERVICE_UNAVAILABLE' })).toThrow();
    expect(() => publicResult({ status: 201 })).toThrow();
  });
});

describe('密码操作的请求回执', () => {
  it.each([['issue_reset', { accepted: true }, 202], ['reset_password', { reset: true }, 200],
    ['change_password', { changed: true }, 200]] as const)('%s 回放最小成功事实', async (operation, data, status) => {
    const f = fixture({ operation, result: { ...data, notification: { status: 'failed', attempts: 3 }, secret: 'private' } });
    f.row.fingerprint = f.keys.digest('v1', 'request', [operation, ...semantic]);
    expect(await f.requests.claim(f.tx, requestId, operation, semantic, now)).toEqual({ replay: { status, data } });
  });
  it('找回申请结果未知时不重新投递，只返回统一受理', async () => {
    const f = fixture({ operation: 'issue_reset', state: 'pending', leaseUntil: now });
    f.row.fingerprint = f.keys.digest('v1', 'request', ['issue_reset', ...semantic]);
    expect(await f.requests.claim(f.tx, requestId, 'issue_reset', semantic, now))
      .toEqual({ replay: { status: 202, data: { accepted: true } } });
    expect(f.db.authChallenge.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { state: 'failed' } }));
  });

  it('找回申请仍在投递时重复请求也只返回统一受理', async () => {
    const f = fixture({ operation: 'issue_reset', state: 'pending' });
    f.row.fingerprint = f.keys.digest('v1', 'request', ['issue_reset', ...semantic]);
    expect(await f.requests.claim(f.tx, requestId, 'issue_reset', semantic, now))
      .toEqual({ replay: { status: 202, data: { accepted: true } } });
    expect(f.db.authChallenge.updateMany).not.toHaveBeenCalled();
  });
});
