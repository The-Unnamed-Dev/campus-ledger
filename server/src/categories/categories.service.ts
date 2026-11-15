import { ConflictException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { SessionService, type Identity } from '../auth/session.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Category, type CategoryMutationOperation, type Prisma } from '../generated/prisma/client.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { type CategoryQueryDto, type CategoryUpdate, type CreateCategoryDto } from './category.dto.js';

export type CategoryResult = Pick<Category, 'id' | 'name' | 'icon' | 'direction' | 'isPreset'> & {
  createdAt: string; updatedAt: string;
};

function present(category: Category): CategoryResult {
  return { id: category.id, name: category.name, icon: category.icon, direction: category.direction,
    isPreset: category.isPreset,
    createdAt: category.createdAt.toISOString(), updatedAt: category.updatedAt.toISOString() };
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const prismaCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

@Injectable()
export class CategoriesService {
  private readonly logger = new Logger(CategoriesService.name);
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) {}

  private async transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(work, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const code = prismaCode(error);
      if (code === 'P2002') {
        throw new ConflictException({ code: ErrorCode.CATEGORY_NAME_CONFLICT, message: '该收支类型下已存在同名分类' });
      }
      // SQL 参数、分类名称、请求标识及原始驱动异常均不进入日志。
      this.logger.warn(`分类事务未确认（code=${typeof code === 'string' && /^P\d{4}$/.test(code) ? code : 'UNKNOWN'}），使用原请求核对结果`);
      throw new ServiceUnavailableException();
    }
  }

  // 预置分类不可删除、改名或改图标；失败不产生幂等回执或任何写入。
  private async assertMutable(tx: Prisma.TransactionClient, identity: Identity, id: string): Promise<void> {
    const category = await tx.category.findFirst({
      where: { id, userId: identity.userId }, select: { isPreset: true },
    });
    if (!category) throw new NotFoundException();
    if (category.isPreset) {
      throw new ConflictException({ code: ErrorCode.CATEGORY_PRESET, message: '预置分类不能删除或修改' });
    }
  }

  create(identity: Identity, input: CreateCategoryDto, key: string): Promise<CategoryResult> {
    const keyHash = digest(['category:create:key:v1', key]);
    const fingerprint = digest(['category:create:payload:v1', input.name, input.icon, input.direction]);
    return this.transaction(async (tx) => {
      // 用户→会话的锁顺序与登出一致，撤销/禁用先提交时不能新增分类。
      await this.sessions.authorizeWrite(tx, identity);
      // MySQL 唯一键锁串行同键请求；失败会连同未完成回执一起回滚。
      await tx.$executeRaw`INSERT INTO category_creations (user_id, key_hash, fingerprint)
        VALUES (${identity.userId}, ${keyHash}, ${fingerprint})
        ON DUPLICATE KEY UPDATE key_hash = key_hash`;
      const where = { userId_keyHash: { userId: identity.userId, keyHash } };
      const receipt = await tx.categoryCreation.findUniqueOrThrow({ where });
      if (receipt.fingerprint !== fingerprint) {
        throw new ConflictException({ code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '请求标识与原操作不一致' });
      }
      if (receipt.result !== null) return receipt.result as unknown as CategoryResult;
      const now = new Date();
      const category = await tx.category.create({ data: { id: randomBytes(16).toString('hex'),
        userId: identity.userId, name: input.name, icon: input.icon, direction: input.direction,
        isPreset: false, createdAt: now, updatedAt: now } });
      const result = present(category);
      await tx.categoryCreation.update({ where, data: { result } });
      return result;
    });
  }

  list(identity: Identity, query: CategoryQueryDto): Promise<CategoryResult[]> {
    return this.transaction(async (tx) => {
      await this.sessions.authorizeWrite(tx, identity);
      const rows = await tx.category.findMany({ where: { userId: identity.userId,
        ...(query.direction === undefined ? {} : { direction: query.direction }) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return rows.map(present);
    });
  }

  update(identity: Identity, id: string, input: CategoryUpdate, key: string): Promise<CategoryResult> {
    return this.mutate(identity, 'update', key, [id, input.name, input.icon], async (tx) => {
      await this.assertMutable(tx, identity, id);
      return present(await tx.category.update({ where: { id, userId: identity.userId }, data: input }));
    });
  }

  delete(identity: Identity, id: string, key: string): Promise<{ id: string; deleted: true }> {
    return this.mutate(identity, 'delete', key, [id], async (tx) => {
      await this.assertMutable(tx, identity, id);
      await tx.category.delete({ where: { id, userId: identity.userId } });
      return { id, deleted: true };
    });
  }

  private mutate<T extends Prisma.InputJsonObject>(identity: Identity, operation: CategoryMutationOperation,
    key: string, payload: unknown[], write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const keyHash = digest(['category:mutation:key:v1', key]);
    const fingerprint = digest(['category:mutation:payload:v1', operation, ...payload]);
    const scope = { userId: identity.userId, operation, keyHash };
    return this.transaction(async (tx) => {
      // authorizeWrite 锁定用户行，串行化该用户的写入及同键重放。
      await this.sessions.authorizeWrite(tx, identity);
      const receipt = await tx.categoryMutation.findUnique({ where: { userId_operation_keyHash: scope } });
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) {
          throw new ConflictException({ code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '请求标识与原操作不一致' });
        }
        return receipt.result as unknown as T;
      }
      let result: T;
      try {
        result = await write(tx);
      } catch (error) {
        if (prismaCode(error) === 'P2025') throw new NotFoundException();
        // 只解释删除语句上的外键失败，回执写入失败走事务错误出口。
        if (operation === 'delete' && prismaCode(error) === 'P2003') {
          throw new ConflictException({ code: ErrorCode.CATEGORY_IN_USE, message: '该分类已有账目，无法删除' });
        }
        throw error;
      }
      await tx.categoryMutation.create({ data: { ...scope, fingerprint, result } });
      return result;
    });
  }
}
