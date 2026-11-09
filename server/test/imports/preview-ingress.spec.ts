import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { ImportPreviewController } from '../../src/imports/import-preview.controller.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

jest.setTimeout(45000);
const token = randomBytes(32).toString('base64url');
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const identity = { userId: 'trusted-user', sessionId: 'trusted-session' };
const key = 'x'.repeat(32);
const result = { id: 'a'.repeat(32), state: 'preview_ready', version: 1, createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2026-11-02T00:00:00.000Z', duplicateDetection: 'unavailable', confirmationAvailable: false };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('导入真实 HTTP 接收与断线', () => {
  let app: INestApplication;
  let port: number;
  const imports = { upload: jest.fn<ImportPreviewService['upload']>(), get: jest.fn<ImportPreviewService['get']>(),
    cancel: jest.fn<ImportPreviewService['cancel']>() };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue({ authenticate: async () => identity })
      .overrideProvider(PrismaService).useValue({}).overrideProvider(ImportPreviewService).useValue(imports).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app);
    await app.listen(0, '127.0.0.1'); port = (app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => app.close());
  beforeEach(() => { jest.clearAllMocks(); imports.upload.mockResolvedValue(result); });
  function slow(): ClientRequest {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/imports', method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'Idempotency-Key': key, 'Content-Type': mime,
    } });
    req.on('error', () => {}); req.flushHeaders(); req.write(Buffer.from('x')); return req;
  }
  const upload = () => request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key).set('Content-Type', mime).send(Buffer.from('x'));

  it('两个慢上传占满容量时拒绝第三个，断开后释放容量', async () => {
    const first = slow(), second = slow();
    try {
      const controller = app.get(ImportPreviewController) as unknown as { active: number };
      for (let attempt = 0; attempt < 100 && controller.active !== 2; attempt++) await delay(50);
      expect(controller.active).toBe(2);
      expect((await upload().expect(409)).body.error.code).toBe('REQUEST_IN_PROGRESS');
      expect(imports.upload).not.toHaveBeenCalled();
      first.destroy(); second.destroy();
      for (let attempt = 0; attempt < 100 && controller.active !== 0; attempt++) await delay(50);
      expect(controller.active).toBe(0);
      await upload().expect(201);
      expect(imports.upload).toHaveBeenCalledTimes(1);
    } finally { first.destroy(); second.destroy(); }
  });

  it('未结束的请求在 30 秒接收预算后断开且不调用解析或持久化', async () => {
    const started = Date.now(), req = slow();
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('接收预算未生效')), 37000);
        req.once('close', () => { clearTimeout(timer); resolve(); });
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(29000);
      expect(Date.now() - started).toBeLessThan(37000);
      expect(imports.upload).not.toHaveBeenCalled();
    } finally { req.destroy(); }
  });

  it('解析期间客户端断开会触发取消信号', async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let aborted!: () => void;
    const observed = new Promise<void>((resolve) => { aborted = resolve; });
    imports.upload.mockImplementationOnce(async (_identity, _key, _bytes, signal) => {
      entered();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { aborted(); resolve(); }
        else signal?.addEventListener('abort', () => { aborted(); resolve(); }, { once: true });
      });
      throw new Error('synthetic abort');
    });
    const req = slow(); req.end();
    try {
      await started; req.destroy();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([observed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('取消信号未触发')), 5000); })]);
      } finally { if (timer) clearTimeout(timer); }
      expect(imports.upload).toHaveBeenCalledTimes(1);
    } finally { req.destroy(); }
  });
});
