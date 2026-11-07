import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { AuthKeys } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { AuthKeyRing } from '../../src/auth/auth-key-ring.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from '../../src/auth/auth-store.js';

describe('认证数据库失败语义', () => {
  afterEach(() => jest.restoreAllMocks());
  it('事务返回原结果且预算有限；业务拒绝不改为未知数据库错误', async () => {
    const transaction = jest.fn(async (work: (tx: AuthTransaction) => Promise<unknown>) => work({} as AuthTransaction));
    const store = new AuthStore({ $transaction: transaction } as unknown as PrismaService);
    expect(await store.transaction(async () => 'committed')).toBe('committed');
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 5000, maxWait: 1500 }));
    await expect(store.transaction(async () => { throw new AuthProblem('CHALLENGE_INVALID'); })).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
  });
  it('唯一冲突可识别；未知结果和嵌套诊断不携带原始 SQL 或秘密', async () => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const transaction = jest.fn<() => Promise<never>>();
    const store = new AuthStore({ $transaction: transaction } as unknown as PrismaService);
    transaction.mockRejectedValueOnce(Object.assign(new Error('private-sql-marker'), {
      code: 'P2002', meta: { driverAdapterError: { cause: { originalCode: '1062', originalMessage: 'private-parameter-marker' } } },
    }));
    await expect(store.transaction(async () => {})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', duplicate: true });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('driver=1062'));
    for (const error of [new Error('private-sql-marker'), { code: 'private-sql-marker', meta: { code: 'private-parameter-marker' } }, null]) {
      transaction.mockRejectedValueOnce(error);
      await expect(store.transaction(async () => {})).rejects.toBeInstanceOf(AuthDatabaseFailure);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-sql-marker');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-parameter-marker');
  });

  it('只将带 Prisma 错误码的存储故障标为可执行受控恢复，未知异常保留 503', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const transaction = jest.fn<() => Promise<never>>();
    const store = new AuthStore({ $transaction: transaction } as unknown as PrismaService);
    transaction.mockRejectedValueOnce(Object.assign(new Error('synthetic storage failure'), { code: 'P2010' }));
    await expect(store.transaction(async () => {})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', recoverableStorage: true });
    transaction.mockRejectedValueOnce(new Error('synthetic programming failure'));
    await expect(store.transaction(async () => {})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', recoverableStorage: false });
  });
});

function rateFixture() {
  const now = new Date('2026-11-02T00:00:00.000Z');
  const keys = new AuthKeys({ mode: 'test', activeKeyId: 'v2', keys: new Map([['v1', randomBytes(32)], ['v2', randomBytes(32)]]) });
  const version = { id: 'v2', fingerprint: keys.keyFingerprint('v2'), retainUntil: new Date(now.getTime() + 86400000) };
  const db = { $executeRaw: jest.fn(async (..._args: unknown[]) => 1),
    authKeyVersion: { findMany: jest.fn(async () => [version]), findUniqueOrThrow: jest.fn(async () => version), update: jest.fn(async () => version) },
    authRateBucket: { findFirstOrThrow: jest.fn(async () => ({ id: 'b'.repeat(64) })) },
    authRateEvent: { findFirst: jest.fn<() => Promise<{ createdAt: Date } | null>>().mockResolvedValue(null),
      findMany: jest.fn(async (): Promise<{ createdAt: Date }[]> => []), create: jest.fn(async () => ({})) } };
  const tx = db as unknown as AuthTransaction;
  const store = { transaction: async <T>(work: (input: AuthTransaction) => Promise<T>): Promise<T> => work(tx) } as AuthStore;
  return { now, keys, db, tx, version, rates: new AuthRateLimiter(store, keys, () => now, new AuthKeyRing(keys)) };
}

describe('持久化预算与轮换保护', () => {
  it('已有更晚的密钥保留期不能被较早的入口时间覆盖', async () => {
    const f = rateFixture();
    const required = new Date(f.now.getTime() + 86400000 + 10000);
    f.version.retainUntil = required;
    await f.rates.source('127.0.0.1');
    const update = f.db.$executeRaw.mock.calls.find((call) => String(call[0]).includes('GREATEST'));
    expect(update).toBeDefined();
    expect(update?.[1]).toEqual(new Date(f.now.getTime() + 86400000));
    expect(f.db.authKeyVersion.update).not.toHaveBeenCalled();
  });
  it('来源预算只写活动版本一个事件，数据库参数不含原始 IP', async () => {
    const f = rateFixture();
    await f.rates.source('203.0.113.44');
    expect(f.db.authRateEvent.create).toHaveBeenCalledTimes(1);
    expect(f.db.authRateEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: 'request' }) }));
    expect(JSON.stringify(f.db.$executeRaw.mock.calls)).not.toContain('203.0.113.44');
    expect(f.db.$executeRaw.mock.calls.some((call) => String(call[0]).includes('GREATEST'))).toBe(true);
  });
  it('旧版本仍在保留期但未配置、同名换钥或当前指纹不符时拒绝', async () => {
    const f = rateFixture();
    f.db.authKeyVersion.findMany.mockResolvedValueOnce([{ ...f.version, id: 'retired' }]);
    await expect(f.rates.source('127.0.0.1')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    f.db.authKeyVersion.findMany.mockResolvedValueOnce([{ ...f.version, fingerprint: '0'.repeat(64) }]);
    await expect(f.rates.source('127.0.0.1')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    f.db.authKeyVersion.findMany.mockResolvedValueOnce([]);
    f.db.authKeyVersion.findUniqueOrThrow.mockResolvedValueOnce({ ...f.version, fingerprint: '0'.repeat(64) });
    await expect(f.rates.source('127.0.0.1')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(f.db.authRateEvent.create).not.toHaveBeenCalled();
  });
  it('来源已有六十次请求时拒绝，返回剩余窗口秒数而不增加事件', async () => {
    const f = rateFixture();
    f.db.authRateEvent.findMany.mockResolvedValue(Array.from({ length: 60 }, () => ({ createdAt: new Date(f.now.getTime() - 1000) })));
    await expect(f.rates.source('127.0.0.1')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 899 });
    expect(f.db.authRateEvent.create).not.toHaveBeenCalled();
  });
  it('各版本目标桶用稳定顺序上锁，发送间隔未到时不新增事件', async () => {
    const f = rateFixture();
    const buckets = await f.rates.lockTarget(f.tx, 'email', 'a@example.com');
    expect(buckets).toHaveLength(2); expect(buckets).toEqual([...buckets].sort());
    expect(JSON.stringify(f.db.$executeRaw.mock.calls)).not.toContain('a@example.com');
    f.db.authRateEvent.findFirst.mockResolvedValueOnce({ createdAt: new Date(f.now.getTime() - 59999) });
    await expect(f.rates.send(f.tx, buckets, f.now)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 1 });
    expect(f.db.authRateEvent.create).not.toHaveBeenCalled();
    f.db.authRateEvent.findFirst.mockResolvedValueOnce({ createdAt: new Date(f.now.getTime() - 60000) });
    await expect(f.rates.send(f.tx, buckets, f.now)).resolves.toBeUndefined();
    expect(f.db.authRateEvent.create).toHaveBeenCalledTimes(1);
  });
  it('目标发送一小时五次、校验十五分钟十次均不允许追加', async () => {
    const f = rateFixture(), buckets = await f.rates.lockTarget(f.tx, 'phone', '+8613800138000');
    f.db.authRateEvent.findMany.mockResolvedValueOnce(Array.from({ length: 5 }, () => ({ createdAt: new Date(f.now.getTime() - 1000) })));
    await expect(f.rates.send(f.tx, buckets, f.now)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 3599 });
    f.db.authRateEvent.findMany.mockResolvedValueOnce(Array.from({ length: 10 }, () => ({ createdAt: new Date(f.now.getTime() - 1000) })));
    await expect(f.rates.verify(f.tx, buckets, f.now)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 899 });
    expect(f.db.authRateEvent.create).not.toHaveBeenCalled();
    await expect(f.rates.verify(f.tx, buckets, f.now)).resolves.toBeUndefined();
    expect(f.db.authRateEvent.create).toHaveBeenCalledTimes(1);
  });
});
