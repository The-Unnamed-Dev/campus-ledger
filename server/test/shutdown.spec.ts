import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { BudgetReadPrismaService } from '../src/budgets/budget-read-prisma.service.js';
import { configureApp } from '../src/bootstrap.js';

/**
 * 应用关闭路径：确保 close() 时 Prisma 连接池被释放。
 *
 * 这里不用 SIGTERM 验证：Windows 没有真正的信号，进程间 kill 是强制终止，
 * 测不出 shutdown hook 是否执行。真正的信号路径需要在 Linux 容器里验。
 * 本用例证明的是钩子链路本身——configureApp 的 enableShutdownHooks 注册了
 * 关闭钩子，Nest 在 close() 时调用 PrismaService.onModuleDestroy。
 */
describe('应用关闭路径', () => {
  let app: INestApplication;
  let disconnect: jest.Mock<() => Promise<void>>;
  let budgetDisconnect: jest.Mock<() => Promise<void>>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    const prisma = app.get(PrismaService);
    disconnect = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    (prisma as unknown as { $disconnect: () => Promise<void> }).$disconnect = disconnect;
    budgetDisconnect = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    (app.get(BudgetReadPrismaService) as unknown as { $disconnect: () => Promise<void> }).$disconnect = budgetDisconnect;
  });

  it('关闭应用时释放 Prisma 连接', async () => {
    await app.close();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(budgetDisconnect).toHaveBeenCalledTimes(1);
  });
});
