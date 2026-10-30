import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * 用测试替身替换数据库层，验证两个探针的语义差异：
 * 存活检查不受数据库影响，就绪检查必须反映数据库可用性。
 */
describe('健康检查', () => {
  let app: INestApplication;
  let isReady: ReturnType<typeof jest.fn>;

  beforeAll(async () => {
    isReady = jest.fn();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue({ isReady, onModuleDestroy: jest.fn() })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('数据库可用时 readyz 返回 200', async () => {
    isReady.mockResolvedValue(true);
    const response = await request(app.getHttpServer()).get('/readyz').expect(200);
    expect(response.body).toEqual({ data: { status: 'ready' } });
  });

  it('数据库不可用时 readyz 返回 503 与 NOT_READY', async () => {
    isReady.mockResolvedValue(false);
    const response = await request(app.getHttpServer()).get('/readyz').expect(503);
    expect(response.body.error.code).toBe('NOT_READY');
  });

  it('数据库不可用时 healthz 仍然 200', async () => {
    isReady.mockResolvedValue(false);
    const response = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(response.body).toEqual({ data: { status: 'ok' } });
  });

  it('就绪失败的日志不打堆栈（探针高频调用，避免刷屏）', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    isReady.mockResolvedValue(false);

    await request(app.getHttpServer()).get('/readyz').expect(503);

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('readyz 的判定只依赖一次探针调用', async () => {
    isReady.mockClear();
    isReady.mockResolvedValue(true);
    await request(app.getHttpServer()).get('/readyz').expect(200);
    expect(isReady).toHaveBeenCalledTimes(1);
  });

  it('探针预算来自配置而不是写死在控制器里', async () => {
    isReady.mockClear();
    isReady.mockResolvedValue(true);
    await request(app.getHttpServer()).get('/readyz').expect(200);

    // 默认值 2000ms（DB_READY_TIMEOUT_MS 未设置时），见 src/config/env.ts
    expect(isReady).toHaveBeenCalledWith(2000);
  });
});
