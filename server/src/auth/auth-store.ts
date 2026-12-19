import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AuthProblem } from './auth-error.js';

export type AuthTransaction = Prisma.TransactionClient;
export class AuthDatabaseFailure extends AuthProblem {
  constructor(readonly duplicate: boolean, readonly recoverableStorage = false) { super('SERVICE_UNAVAILABLE'); }
}

@Injectable()
export class AuthStore {
  private readonly logger = new Logger(AuthStore.name);
  constructor(private readonly prisma: PrismaService) {}

  async transaction<T>(
    work: (tx: AuthTransaction) => Promise<T>,
    isolationLevel: 'ReadCommitted' | 'RepeatableRead' = 'ReadCommitted',
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(work, {
        isolationLevel, maxWait: 1500, timeout: 5000,
      });
    } catch (error) {
      if (error instanceof AuthProblem) throw error;
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      // Prisma 异常可包含查询参数、联系地址和派生记录；认证路径仅记录允许的诊断码。
      const safe = typeof code === 'string' && /^P[0-9]{4}$/.test(code) ? code : 'UNKNOWN';
      const meta = typeof error === 'object' && error !== null && 'meta' in error
        ? error.meta as { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } } } : undefined;
      const diagnostic = meta?.driverAdapterError?.cause?.originalCode ?? meta?.code;
      const driverCode = typeof diagnostic === 'string' && /^[A-Z0-9_]{1,32}$/.test(diagnostic) ? diagnostic : 'UNKNOWN';
      this.logger.warn(`认证事务未确认（code=${safe}, driver=${driverCode}），使用原请求核对结果`);
      throw new AuthDatabaseFailure(code === 'P2002', safe !== 'UNKNOWN');
    }
  }
}
