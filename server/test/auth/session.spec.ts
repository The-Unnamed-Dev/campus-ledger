import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { AuthKeys, sha256 } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { AuthStore, type AuthTransaction } from '../../src/auth/auth-store.js';
import { PasswordHasher } from '../../src/auth/password-hasher.js';
import { SessionService } from '../../src/auth/session.service.js';
import { bearer } from '../../src/auth/session.guard.js';

const now = new Date('2026-11-02T00:00:00Z');
const token = randomBytes(32).toString('base64url');

function fixture() {
  const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const user = { id: 'a'.repeat(32), account: 'student_7', enabled: true, securityVersion: 2, passwordHash: 'hash' };
  const row = { id: 'b'.repeat(32), userId: user.id, tokenHash: sha256(token), securityVersion: 2,
    revokedAt: null as Date | null, expiresAt: new Date(now.getTime() + 10000), lastUsedAt: now, user };
  const db = { $queryRaw: jest.fn(async (query: TemplateStringsArray) => query.join('').includes('FROM users') ? [user] : [row]), $executeRaw: jest.fn(async () => 1),
    authSession: { findUnique: jest.fn(async () => row), update: jest.fn(async () => row),
      updateMany: jest.fn(async () => ({ count: 1 })), create: jest.fn(async () => row) },
    user: { findUnique: jest.fn(async () => user) },
    authRequest: { findUniqueOrThrow: jest.fn(async () => ({ id: 'c'.repeat(32), state: 'pending', ownerToken: 'd'.repeat(32) })),
      update: jest.fn(async () => ({})) },
    authRateEvent: { deleteMany: jest.fn(async () => ({ count: 1 })) } };
  const store = { transaction: async <T>(fn: (tx: AuthTransaction) => Promise<T>) => fn(db as unknown as AuthTransaction) } as AuthStore;
  const rates = { lockAccount: jest.fn(async () => ['bucket']), reserveLogin: jest.fn(async () => 'event') } as unknown as AuthRateLimiter;
  const hasher = { verify: jest.fn<PasswordHasher['verify']>().mockResolvedValue(true) } as unknown as PasswordHasher;
  const service = new SessionService(store, keys, rates, hasher, () => now);
  return { service, db, row, user, hasher };
}

describe('持久会话鉴权', () => {
  it('有效会话更新空闲时间并返回可信用户', async () => {
    const f = fixture();
    await expect(f.service.authenticate(token)).resolves.toEqual({ userId: f.user.id, sessionId: f.row.id });
    expect(f.db.authSession.update).toHaveBeenCalledTimes(1);
  });
  it.each(['revoked', 'absolute', 'idle', 'disabled', 'version'])('拒绝失效会话：%s', async (reason) => {
    const f = fixture();
    if (reason === 'revoked') f.row.revokedAt = now;
    if (reason === 'absolute') f.row.expiresAt = now;
    if (reason === 'idle') f.row.lastUsedAt = new Date(now.getTime() - 86400000);
    if (reason === 'disabled') f.user.enabled = false;
    if (reason === 'version') f.user.securityVersion++;
    await expect(f.service.authenticate(token)).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(f.db.authSession.update).not.toHaveBeenCalled();
  });
  it('重复登出安全，且只撤销匹配令牌的会话', async () => {
    const f = fixture();
    await expect(f.service.logout(token)).resolves.toEqual({ loggedOut: true });
    await expect(f.service.logout(token)).resolves.toEqual({ loggedOut: true });
    expect(f.db.authSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: f.row.id, revokedAt: null } }));
  });
  it('业务写入使用事务内会话与用户重检', async () => {
    const f = fixture(); f.row.revokedAt = now;
    await expect(f.service.authorizeWrite(f.db as unknown as AuthTransaction,
      { userId: f.user.id, sessionId: f.row.id })).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });
  it('会话归属与锁定读取的账号不一致时拒绝', async () => {
    const f = fixture(); f.row.userId = 'f'.repeat(32);
    await expect(f.service.authorizeWrite(f.db as unknown as AuthTransaction,
      { userId: f.user.id, sessionId: f.row.id })).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });
  it('当前身份返回可读账号与昵称，昵称缺失时为 null', async () => {
    const f = fixture();
    await expect(f.service.me({ userId: f.user.id, sessionId: f.row.id }))
      .resolves.toEqual({ userId: f.user.id, account: 'student_7', nickname: null });
    f.db.user.findUnique.mockResolvedValue({ ...f.user, profile: { nickname: '小七' } } as unknown as typeof f.user);
    await expect(f.service.me({ userId: f.user.id, sessionId: f.row.id }))
      .resolves.toEqual({ userId: f.user.id, account: 'student_7', nickname: '小七' });
  });
  it('当前身份读取仍校验会话有效性', async () => {
    const f = fixture(); f.row.revokedAt = now;
    await expect(f.service.me({ userId: f.user.id, sessionId: f.row.id }))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
  });
  it.each(['Bearer ', 'bearer ', 'BEARER ', 'bEaReR   '])('接受合法认证方案和空格且保留令牌原文：%s', (prefix) => {
    const mixedCaseToken = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 32)).toString('base64url');
    expect(bearer(`${prefix}${mixedCaseToken}`)).toBe(mixedCaseToken);
  });
  it('拒绝非法方案、分隔符和非规范 32 字节令牌', () => {
    for (const value of [undefined, null, 1, {}, ['Bearer', token], 'Bearer short', `Basic ${token}`,
      `Bearer${token}`, `Bearer\t${token}`, `Bearer\u00a0${token}`, ` Bearer ${token}`,
      `Bearer ${token} `, `Bearer ${token}\n`, `Bearer ${token}=`, `Bearer ${'A'.repeat(42)}B`])
      expect(() => bearer(value)).toThrow();
  });
});

describe('登录验密与签发边界', () => {
  function loginFixture() {
    const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
    const user = { id: 'a'.repeat(32), account: 'student_7', enabled: true, securityVersion: 1, passwordHash: 'hash' };
    const row = { id: '', keyId: 'v1', fingerprint: '', operation: 'login', ownerToken: '', state: 'pending',
      expiresAt: new Date(now.getTime() + 86400000), leaseUntil: new Date(now.getTime() + 30000) };
    const db = { $queryRaw: jest.fn(async () => []),
      $executeRaw: jest.fn(async (sql: TemplateStringsArray, ...params: unknown[]) => {
        if (sql.join('?').includes('INSERT INTO auth_requests')) {
          row.id = params[0] as string; row.fingerprint = params[3] as string; row.ownerToken = params[4] as string;
        }
        return 1;
      }),
      authRequest: { findUniqueOrThrow: jest.fn(async () => row), update: jest.fn(async () => row), updateMany: jest.fn(async () => ({ count: 1 })) },
      authSession: { updateMany: jest.fn(async () => ({ count: 1 })), create: jest.fn(async () => ({})) },
      user: { findUnique: jest.fn(async () => ({ ...user })) },
      authRateEvent: { deleteMany: jest.fn(async () => ({ count: 1 })) } };
    const store = { transaction: async <T>(fn: (tx: AuthTransaction) => Promise<T>) => fn(db as unknown as AuthTransaction) } as AuthStore;
    const rates = { lockAccount: jest.fn(async () => ['bucket']), reserveLogin: jest.fn(async () => 'event') } as unknown as AuthRateLimiter;
    const verify = jest.fn<PasswordHasher['verify']>().mockResolvedValue(true);
    const service = new SessionService(store, keys, rates, { verify } as unknown as PasswordHasher, () => now);
    return { service, db, user, verify };
  }

  it('成功只保存令牌摘要，并先撤销同请求的旧会话', async () => {
    const f = loginFixture();
    const result = await f.service.login('student_7', 'valid password', 'k'.repeat(32));
    expect(result.token).toHaveLength(43);
    expect(f.db.authSession.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ tokenHash: sha256(result.token) }) }));
    expect(f.db.authSession.updateMany.mock.invocationCallOrder[0]).toBeLessThan(f.db.authSession.create.mock.invocationCallOrder[0]!);
  });

  it('验密期间安全版本变化时不签发新令牌', async () => {
    const f = loginFixture();
    f.verify.mockImplementation(async () => { f.user.securityVersion++; return true; });
    await expect(f.service.login('student_7', 'valid password', 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(f.db.authSession.create).not.toHaveBeenCalled();
  });

  it('密码错误不签发，也不删除失败计数', async () => {
    const f = loginFixture(); f.verify.mockResolvedValue(false);
    await expect(f.service.login('student_7', 'wrong password', 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(f.db.authSession.create).not.toHaveBeenCalled();
    expect(f.db.authRateEvent.deleteMany).not.toHaveBeenCalled();
  });

  it('派生故障释放失败预算和请求执行权，返回 503', async () => {
    const f = loginFixture(); f.verify.mockRejectedValue(new AuthProblem('SERVICE_UNAVAILABLE'));
    await expect(f.service.login('student_7', 'valid password', 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.authRateEvent.deleteMany).toHaveBeenCalledWith({ where: { id: 'event' } });
    expect(f.db.authRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ state: 'pending' }), data: { leaseUntil: now },
    }));
    expect(f.db.authSession.create).not.toHaveBeenCalled();
  });
  it('派生故障时已被其他执行者接管，不删除其预留预算', async () => {
    const f = loginFixture(); f.verify.mockRejectedValue(new AuthProblem('SERVICE_UNAVAILABLE'));
    f.db.authRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(f.service.login('student_7', 'valid password', 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.authRateEvent.deleteMany).not.toHaveBeenCalled();
  });
  it('未知账号仍执行同成本虚拟验密，禁用账号也不跳过验密', async () => {
    const unknown = loginFixture();
    unknown.db.user.findUnique.mockImplementation(async () => null as unknown as typeof unknown.user);
    await expect(unknown.service.login('student_7', 'valid password', 'k'.repeat(32)))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(unknown.verify).toHaveBeenCalledWith('valid password', expect.stringMatching(/^scrypt\$1\$131072\$8\$1\$/));
    const disabled = loginFixture(); disabled.user.enabled = false;
    await expect(disabled.service.login('student_7', 'valid password', 'm'.repeat(32)))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
    expect(disabled.verify).toHaveBeenCalledTimes(1);
  });
});
