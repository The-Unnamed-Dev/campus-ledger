import { jest } from '@jest/globals';
import { Controller, Get, HttpCode, Logger, Res } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/bootstrap.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { NotReadyException } from '../src/common/errors/not-ready.exception.js';
import { getRequestId, installRequestTracking, resolveRequestId } from '../src/common/http/request-id.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

@Controller('__tracking')
class TrackingTestController {
  @Get('ok')
  ok(): { ok: true } {
    return { ok: true };
  }

  @Get('empty')
  @HttpCode(204)
  empty(): void {
    // 无响应体场景
  }

  @Get('receipts/:key')
  receipt(): { ok: true } {
    return { ok: true };
  }

  @Get('boom')
  boom(): never {
    throw new Error('synthetic tracking failure');
  }

  @Get('not-ready')
  notReady(): never {
    throw new NotReadyException();
  }

  @Get('stream-abort')
  streamAbort(@Res() res: { status(code: number): { flushHeaders?: () => void; destroy: () => void } }): void {
    const raw = res.status(200);
    raw.flushHeaders?.();
    raw.destroy();
  }
}

describe('resolveRequestId / getRequestId 单元测试', () => {
  it('校验 8~64 字符边界并拒绝多值或控制字符', () => {
    const minValid = 'a'.repeat(8);
    const maxValid = 'Z'.repeat(64);
    expect(resolveRequestId(minValid)).toBe(minValid);
    expect(resolveRequestId(maxValid)).toBe(maxValid);

    for (const invalid of [
      undefined,
      'a'.repeat(7),
      'a'.repeat(65),
      'abc\r\ndef123',
      ['valid-id-1', 'valid-id-2'],
    ]) {
      const resolved = resolveRequestId(invalid);
      expect(resolved).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it('getRequestId 对非对象与未标记请求返回 undefined', () => {
    expect(getRequestId(null)).toBeUndefined();
    expect(getRequestId({})).toBeUndefined();
  });
});

describe('请求追踪与 Express 响应头安全边界 (#178)', () => {
  let app: INestApplication;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let warnSpy: ReturnType<typeof jest.spyOn>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TrackingTestController],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    // 验证重复调用 installRequestTracking 不会重复挂中间件
    installRequestTracking(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('关闭 X-Powered-By 并为成功、204、404 与 5xx 响应输出唯一 X-Request-Id', async () => {
    for (const [path, status] of [
      ['/__tracking/ok', 200],
      ['/__tracking/empty', 204],
      ['/__tracking/missing', 404],
      ['/__tracking/boom', 500],
      ['/__tracking/not-ready', 503],
    ] as const) {
      const response = await request(app.getHttpServer()).get(path).expect(status);
      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it('透传合法的入站 X-Request-Id 并写入单次访问日志与 5xx 异常日志', async () => {
    const requestId = 'trace_req-2026.1217-01';
    const response = await request(app.getHttpServer())
      .get('/__tracking/boom')
      .set('X-Request-Id', requestId)
      .expect(500);

    expect(response.headers['x-request-id']).toBe(requestId);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const accessLogs = JSON.stringify(logSpy.mock.calls);
    const errorLogs = JSON.stringify(errorSpy.mock.calls);
    expect(accessLogs).toContain(`[req=${requestId}] GET /__tracking/boom 500 `);
    expect(errorLogs).toContain(`[req=${requestId}] 服务端异常，已返回 500`);
  });

  it('前导为 1+10 位数字的合法 X-Request-Id 不会被日志脱敏规则误伤', async () => {
    const hexLookingLikePhone = '13800138000bcdef0123456789abcdef';
    await request(app.getHttpServer())
      .get('/__tracking/ok')
      .set('X-Request-Id', hexLookingLikePhone)
      .expect(200);
    await request(app.getHttpServer())
      .get('/__tracking/not-ready')
      .set('X-Request-Id', hexLookingLikePhone)
      .expect(503);
    await request(app.getHttpServer())
      .get('/__tracking/boom')
      .set('X-Request-Id', hexLookingLikePhone)
      .expect(500);

    expect(JSON.stringify(logSpy.mock.calls)).toContain(`[req=${hexLookingLikePhone}] GET /__tracking/ok 200 `);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(`[req=${hexLookingLikePhone}] 503 NOT_READY`);
    expect(JSON.stringify(errorSpy.mock.calls)).toContain(`[req=${hexLookingLikePhone}] 服务端异常，已返回 500`);
  });

  it('客户端在发送响应头后提前断连时仍记录 aborted 访问日志且携带 X-Request-Id', async () => {
    const requestId = 'req-stream-abort-001';
    await expect(
      request(app.getHttpServer())
        .get('/__tracking/stream-abort')
        .set('X-Request-Id', requestId),
    ).rejects.toThrow();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logSpy.mock.calls)).toContain(`[req=${requestId}] GET /__tracking/stream-abort aborted(200) `);
  });

  it('就绪探针 503 的 warn 日志同样关联 X-Request-Id', async () => {
    const requestId = '0123456789abcdef0123456789abcdef';
    const response = await request(app.getHttpServer())
      .get('/__tracking/not-ready')
      .set('X-Request-Id', requestId)
      .expect(503);

    expect(response.headers['x-request-id']).toBe(requestId);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(`[req=${requestId}] 503 NOT_READY`);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('拒绝非法、多值或过短/过长入站 X-Request-Id 并重新生成合法 32 位 ID', async () => {
    for (const bad of ['short', 'a'.repeat(7), 'a'.repeat(65), 'bad id with space', '../etc/passwd', 'abc;injected=1']) {
      const response = await request(app.getHttpServer())
        .get('/__tracking/ok')
        .set('X-Request-Id', bad)
        .expect(200);
      expect(response.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
      expect(response.headers['x-request-id']).not.toBe(bad);
    }

    // Node HTTP 解析器会把重复的 X-Request-Id 请求头合并为逗号分隔串，校验层必须拒绝并重新生成。
    const dup = await request(app.getHttpServer())
      .get('/__tracking/ok')
      .set('X-Request-Id', 'valid-id-first, valid-id-second')
      .expect(200);
    expect(dup.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('直连时手机号形式的请求号重新生成，访问日志和异常日志使用同一个新 ID', async () => {
    for (const id of ['13800138000', '86-13800138000', 'trace.13800138000.end']) {
      const response = await request(app.getHttpServer()).get('/__tracking/boom')
        .set('X-Request-Id', id).expect(500);
      const replacement = response.headers['x-request-id'];
      expect(replacement).toMatch(/^[0-9a-f]{32}$/);
      for (const spy of [logSpy, errorSpy]) {
        const calls = JSON.stringify(spy.mock.calls);
        expect(calls).toContain(`[req=${replacement}]`);
        expect(calls).not.toContain('13800138000');
      }
    }
  });

  it('并发查询回执只记录路由模板，每个请求号恰好对应一条日志', async () => {
    const key = 'synthetic-receipt-key-for-test';
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      request(app.getHttpServer()).get(`/__tracking/receipts/${key}-${i}`).expect(200),
    ));
    const ids = responses.map(response => response.headers['x-request-id']);
    expect(new Set(ids).size).toBe(responses.length);
    expect(logSpy).toHaveBeenCalledTimes(ids.length);
    const logs = JSON.stringify(logSpy.mock.calls);
    for (const id of ids) {
      expect(logs).toContain(`[req=${id}] GET /__tracking/receipts/:key 200 `);
    }
    expect(logs).not.toContain(key);
  });

  it('正常请求、双斜杠 404 和路由匹配前的解析错误均不记录原始输入', async () => {
    const requestId = 'req-query-redaction-001';
    const response = await request(app.getHttpServer())
      .get('/__tracking/ok?token=SYNTHETIC_SECRET_TOKEN&phone=13800138000')
      .set('X-Request-Id', requestId)
      .expect(200);

    expect(response.headers['x-request-id']).toBe(requestId);
    const accessLogs = JSON.stringify(logSpy.mock.calls);
    expect(accessLogs).toContain(`[req=${requestId}] GET /__tracking/ok 200 `);
    expect(accessLogs).not.toContain('SYNTHETIC_SECRET_TOKEN');
    expect(accessLogs).not.toContain('13800138000');

    logSpy.mockClear();
    const doubleSlashId = 'req-double-slash-001';
    await request(app.getHttpServer())
      .get('//__tracking/unknown-receipt-key?token=SYNTHETIC_SECRET_TOKEN')
      .set('X-Request-Id', doubleSlashId)
      .expect(404);
    const doubleLogs = JSON.stringify(logSpy.mock.calls);
    expect(doubleLogs).toContain(`[req=${doubleSlashId}] GET <unmatched> 404 `);
    expect(doubleLogs).not.toContain('unknown-receipt-key');
    expect(doubleLogs).not.toContain('SYNTHETIC_SECRET_TOKEN');

    logSpy.mockClear();
    const badJson = await request(app.getHttpServer()).post('/__tracking/early-receipt-key')
      .type('json').send('{').expect(400);
    const earlyLogs = JSON.stringify(logSpy.mock.calls);
    expect(earlyLogs).toContain(`[req=${badJson.headers['x-request-id']}] POST <unmatched> 400 `);
    expect(earlyLogs).not.toContain('early-receipt-key');
  });
});

describe('完整 AppModule 端点响应头检查 (/healthz, /readyz, /admin, /admin/users)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '3002',
      DATABASE_URL: 'mysql://test_user:test_password@127.0.0.1:3306/campus_ledger_test',
      ADMIN_CONSOLE_URL: '/admin-console/',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .overrideProvider(PrismaService)
      .useValue({ isReady: jest.fn(async () => true), onModuleDestroy: jest.fn() })
      .compile();

    app = moduleRef.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('/healthz、/readyz、/admin 与 /admin/users 均不返回 X-Powered-By 且携带 X-Request-Id', async () => {
    for (const [path, status] of [
      ['/healthz', 200],
      ['/readyz', 200],
      ['/admin', 302],
      ['/admin/users', 401],
    ] as const) {
      const response = await request(app.getHttpServer()).get(path).expect(status);
      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
    }
  });
});
