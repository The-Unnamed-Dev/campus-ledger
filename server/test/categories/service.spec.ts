import { jest } from '@jest/globals';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { CategoriesService } from '../../src/categories/categories.service.js';

describe('分类原子创建与故障语义', () => {
  const input = { name: '餐饮', icon: 'food' as const, direction: 'expense' as const };
  const identity = { userId: 'u', sessionId: 's' };
  const now = new Date('2026-11-03T00:00:00.000Z');
  const category = { id: 'c', userId: 'u', ...input, isPreset: false, createdAt: now, updatedAt: now };
  const receipt: { fingerprint: string; result: Prisma.JsonValue | null } = { fingerprint: '', result: null };
  const tx = {
    $executeRaw: jest.fn(async (_sql: unknown, _user: unknown, _keyHash: unknown, fingerprint: string) => {
      if (!receipt.fingerprint) receipt.fingerprint = fingerprint;
      return 1;
    }),
    categoryCreation: { findUniqueOrThrow: jest.fn(async () => receipt),
      update: jest.fn(async () => receipt) },
    category: { create: jest.fn(async () => category), findMany: jest.fn(async () => [category]) },
  };
  const prisma = { $transaction: jest.fn(async (work: (client: Prisma.TransactionClient) => Promise<unknown>) =>
    work(tx as unknown as Prisma.TransactionClient)) };
  const sessions = { authorizeWrite: jest.fn(async () => {}) };
  const service = new CategoriesService(prisma as unknown as PrismaService, sessions as unknown as SessionService);
  beforeEach(() => { jest.clearAllMocks(); receipt.fingerprint = ''; receipt.result = null; });

  it('写入与回执同一事务，输出不暴露归属和内部摘要', async () => {
    const result = await service.create(identity, input, 'k'.repeat(32));
    expect(result).toEqual({ id: 'c', ...input, isPreset: false, createdAt: now.toISOString(), updatedAt: now.toISOString() });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    expect(sessions.authorizeWrite).toHaveBeenCalledWith(tx, identity);
    expect(sessions.authorizeWrite.mock.invocationCallOrder[0]).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]!);
    expect(tx.categoryCreation.update).toHaveBeenCalledWith(expect.objectContaining({ data: { result } }));
  });
  it('回执重放保持首次结果，异载荷不改原分类', async () => {
    const result = await service.create(identity, input, 'k'.repeat(32));
    receipt.result = result; tx.category.create.mockClear(); tx.categoryCreation.update.mockClear();
    expect(await service.create(identity, input, 'k'.repeat(32))).toEqual(result);
    expect(tx.category.create).not.toHaveBeenCalled(); expect(tx.categoryCreation.update).not.toHaveBeenCalled();
    await expect(service.create(identity, { ...input, icon: 'other' }, 'k'.repeat(32)))
      .rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(tx.category.create).not.toHaveBeenCalled();
  });
  it('事务内会话撤销阻止创建和重放', async () => {
    sessions.authorizeWrite.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await expect(service.create(identity, input, 'k'.repeat(32))).rejects.toMatchObject({ response: { code: 'AUTHENTICATION_FAILED' } });
    expect(tx.$executeRaw).not.toHaveBeenCalled(); expect(tx.category.create).not.toHaveBeenCalled();
  });
  it('数据库唯一冲突转为同名冲突，其他失败转为 503 且无无界重试', async () => {
    tx.category.create.mockRejectedValueOnce(Object.assign(new Error('private SQL'), { code: 'P2002' }));
    await expect(service.create(identity, input, 'k'.repeat(32))).rejects.toMatchObject({ response: { code: 'CATEGORY_NAME_CONFLICT' } });
    expect(tx.categoryCreation.update).not.toHaveBeenCalled();
    prisma.$transaction.mockRejectedValueOnce(new Error('private database credentials'));
    await expect(service.list(identity, {})).rejects.toMatchObject({ status: 503 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });
  it('查询始终带本人条件和稳定排序', async () => {
    const result = await service.list(identity, { direction: 'income' });
    expect(result).toHaveLength(1);
    expect(tx.category.findMany).toHaveBeenCalledWith({ where: { userId: 'u', direction: 'income' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  });
});
