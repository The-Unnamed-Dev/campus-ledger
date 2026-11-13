import { jest } from '@jest/globals';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { CategoriesService } from '../../src/categories/categories.service.js';
import { PRESET_CATEGORIES, createPresetCategories } from '../../src/categories/preset-categories.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { SessionService } from '../../src/auth/session.service.js';

const identity = { userId: 'u', sessionId: 's' };
const key = 'k'.repeat(32);
const now = new Date('2026-11-13T00:00:00.000Z');

describe('预置分类定义与注册事务写入', () => {
  it('支出 6 类、收入 4 类，收入含退款，同方向不重名', () => {
    expect(PRESET_CATEGORIES).toHaveLength(10);
    expect(PRESET_CATEGORIES.filter(category => category.direction === 'expense')).toHaveLength(6);
    expect(PRESET_CATEGORIES.filter(category => category.direction === 'income')).toHaveLength(4);
    expect(PRESET_CATEGORIES.filter(category => category.direction === 'income')
      .map(category => category.name)).toContain('退款');
    for (const direction of ['expense', 'income']) {
      const names = PRESET_CATEGORIES.filter(category => category.direction === direction).map(category => category.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });
  it('一次 createMany 写入带 isPreset 的本人分类，ID 与时间由服务端生成', async () => {
    const createMany = jest.fn(async (_args: unknown) => ({ count: 10 }));
    const tx = { category: { createMany } } as unknown as Prisma.TransactionClient;
    await createPresetCategories(tx, identity.userId, now);
    expect(createMany).toHaveBeenCalledTimes(1);
    const data = (createMany.mock.calls[0]![0] as { data: {
      id: string; userId: string; isPreset: boolean; createdAt: Date; updatedAt: Date }[] }).data;
    expect(data).toHaveLength(10);
    expect(data.every(category => category.userId === identity.userId && category.isPreset === true
      && /^[a-f0-9]{32}$/.test(category.id) && category.createdAt === now && category.updatedAt === now)).toBe(true);
  });
});

describe('预置分类不可删除或修改', () => {
  const preset = { id: 'p'.repeat(32), isPreset: true };
  const custom = { id: 'c'.repeat(32), isPreset: false };
  const full = (category: { id: string; isPreset: boolean }) => ({ ...category,
    userId: identity.userId, name: category.id === preset.id ? '餐饮' : '奶茶',
    icon: 'food' as const, direction: 'expense' as const, createdAt: now, updatedAt: now });
  let current: { id: string; isPreset: boolean } = preset;
  const tx = {
    category: {
      findFirst: jest.fn(async () => current),
      delete: jest.fn(async () => custom),
      update: jest.fn(async () => custom),
      findMany: jest.fn(async () => [preset, custom].map(full)),
    },
    categoryMutation: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async () => null),
    },
  };
  const prisma = { $transaction: jest.fn(async (work: (client: Prisma.TransactionClient) => Promise<unknown>) =>
    work(tx as unknown as Prisma.TransactionClient)) };
  const sessions = { authorizeWrite: jest.fn(async () => {}) };
  const service = new CategoriesService(prisma as unknown as PrismaService, sessions as unknown as SessionService);
  beforeEach(() => {
    jest.clearAllMocks(); current = preset;
    tx.categoryMutation.findUnique.mockResolvedValue(null);
  });

  it.each(['delete', 'update'] as const)('%s 预置分类返回 409，且不写回执、不产生写入', async (operation) => {
    const action = operation === 'delete'
      ? service.delete(identity, preset.id, key)
      : service.update(identity, preset.id, { name: '改名' }, key);
    await expect(action).rejects.toMatchObject({ response: { code: 'CATEGORY_PRESET' } });
    expect(tx.category.delete).not.toHaveBeenCalled();
    expect(tx.category.update).not.toHaveBeenCalled();
    expect(tx.categoryMutation.create).not.toHaveBeenCalled();
  });
  it('自定义分类仍可删除并写入幂等回执', async () => {
    current = custom;
    expect(await service.delete(identity, custom.id, key)).toEqual({ id: custom.id, deleted: true });
    expect(tx.category.delete).toHaveBeenCalledWith({ where: { id: custom.id, userId: identity.userId } });
    expect(tx.categoryMutation.create).toHaveBeenCalledTimes(1);
  });
  it('列表返回 isPreset 供前端识别', async () => {
    const result = await service.list(identity, {});
    expect(result.map(category => category.isPreset)).toEqual([true, false]);
  });
});
