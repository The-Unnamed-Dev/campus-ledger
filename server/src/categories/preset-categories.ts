import { randomBytes } from 'node:crypto';
import type { CategoryIcon, LedgerDirection, Prisma } from '../generated/prisma/client.js';

export interface PresetCategory {
  readonly name: string;
  readonly icon: CategoryIcon;
  readonly direction: LedgerDirection;
}

// PRD §4、§10 与「实现对接边界」：预置分类由服务端在注册事务内创建，不回填已有账号。
export const PRESET_CATEGORIES: readonly PresetCategory[] = [
  { name: '餐饮', icon: 'food', direction: 'expense' },
  { name: '生活', icon: 'shopping', direction: 'expense' },
  { name: '出行', icon: 'transport', direction: 'expense' },
  { name: '学习', icon: 'study', direction: 'expense' },
  { name: '娱乐', icon: 'entertainment', direction: 'expense' },
  { name: '其他', icon: 'other', direction: 'expense' },
  { name: '生活费', icon: 'salary', direction: 'income' },
  { name: '兼职', icon: 'scholarship', direction: 'income' },
  { name: '退款', icon: 'gift', direction: 'income' },
  { name: '其他', icon: 'other', direction: 'income' },
];

export async function createPresetCategories(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<void> {
  await tx.category.createMany({
    data: PRESET_CATEGORIES.map(category => ({
      id: randomBytes(16).toString('hex'),
      userId,
      name: category.name,
      icon: category.icon,
      direction: category.direction,
      isPreset: true,
      createdAt: now,
      updatedAt: now,
    })),
  });
}
