import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { AppConfig } from '../src/config/env.js';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  dbReadyTimeoutMs: 2000,
  db: {
    host: '127.0.0.1',
    port: 3306,
    user: 'test_user',
    password: 'test_password',
    database: 'campus_ledger_test',
    connectTimeoutMs: 1000,
    acquireTimeoutMs: 1500,
    poolSize: 10,
    queryTimeoutMs: 10000,
    socketTimeoutMs: 30000,
  },
};

/**
 * 直接覆盖实例方法，避免依赖 Prisma 内部属性描述符。
 * 类型必须写全：`jest.fn()` 的默认签名返回值是 unknown，
 * 赋给返回 Promise 的属性会造成类型不兼容（也会掩盖真实错误）。
 */
type QueryRaw = (...args: unknown[]) => Promise<unknown>;
type Disconnect = () => Promise<void>;

type PrismaInternals = {
  $queryRaw: QueryRaw;
  $disconnect: Disconnect;
};

function internalsOf(service: PrismaService): PrismaInternals {
  return service as unknown as PrismaInternals;
}

function mockQueryRaw(): jest.Mock<QueryRaw> {
  return jest.fn<QueryRaw>();
}

describe('PrismaService 生命周期', () => {
  it('构造时不建立连接（数据库不可用也能起进程）', () => {
    expect(() => new PrismaService(config)).not.toThrow();
  });

  it('模块销毁时释放连接池', async () => {
    const service = new PrismaService(config);
    const disconnect = jest.fn<Disconnect>().mockResolvedValue(undefined);
    internalsOf(service).$disconnect = disconnect;

    await service.onModuleDestroy();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('探针成功时就绪', async () => {
    const service = new PrismaService(config);
    internalsOf(service).$queryRaw = mockQueryRaw().mockResolvedValue([{ '1': 1 }]);

    await expect(service.isReady(500)).resolves.toBe(true);
  });

  it('探针抛错时不就绪', async () => {
    const service = new PrismaService(config);
    internalsOf(service).$queryRaw = mockQueryRaw().mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(service.isReady(500)).resolves.toBe(false);
  });

  it('探针失败的日志不含账号等内容', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new PrismaService(config);
    const leaky = Object.assign(new Error('Access denied for user root@db.internal'), {
      code: 'ER_ACCESS_DENIED_ERROR',
    });
    internalsOf(service).$queryRaw = mockQueryRaw().mockRejectedValue(leaky);

    await service.isReady(500);

    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain('root@db.internal');
    expect(logged).toContain('ER_ACCESS_DENIED_ERROR');
    warnSpy.mockRestore();
  });

  it('探针超过时间预算时判为不就绪，不无限等待', async () => {
    const service = new PrismaService(config);
    internalsOf(service).$queryRaw = mockQueryRaw().mockReturnValue(new Promise(() => undefined));

    const startedAt = Date.now();
    await expect(service.isReady(80)).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('超时与连接失败在日志里可区分', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const timedOut = new PrismaService(config);
    internalsOf(timedOut).$queryRaw = mockQueryRaw().mockReturnValue(new Promise(() => undefined));
    await timedOut.isReady(50);

    const refused = new PrismaService(config);
    internalsOf(refused).$queryRaw = mockQueryRaw().mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    );
    await refused.isReady(50);

    // 两种故障的处置完全不同：超时看慢查询/连接池，ECONNREFUSED 看网络/配置。
    // 若都退化成「类型=Error」，这条断言会失败。
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain('READY_TIMEOUT');
    expect(logged).toContain('ECONNREFUSED');

    warnSpy.mockRestore();
  });

  it('超时后补记底层真实原因，不让日志只剩 READY_TIMEOUT', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new PrismaService(config);

    // 预算 30ms，底层 200ms 后才失败：先返回「超时」，再补一条真实原因
    const late = Object.assign(new Error('pool failed to retrieve a connection'), {
      code: 'P2010',
    });
    internalsOf(service).$queryRaw = mockQueryRaw().mockImplementation(
      () => new Promise((_resolve, reject) => setTimeout(() => reject(late), 200)),
    );

    await expect(service.isReady(30)).resolves.toBe(false);
    const beforeLate = JSON.stringify(warnSpy.mock.calls);
    expect(beforeLate).toContain('READY_TIMEOUT');
    expect(beforeLate).not.toContain('P2010');

    await new Promise((resolve) => setTimeout(resolve, 300));

    const afterLate = JSON.stringify(warnSpy.mock.calls);
    expect(afterLate).toContain('底层随后失败');
    expect(afterLate).toContain('P2010');

    warnSpy.mockRestore();
  });
});
