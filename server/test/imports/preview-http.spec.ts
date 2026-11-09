import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { ImportParseError, type ImportFailureCode } from '../../src/imports/import-types.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const id = 'a'.repeat(32), key = 'k'.repeat(32), token = randomBytes(32).toString('base64url');
const identity = { userId: 'trusted-user', sessionId: 'trusted-session' };

describe('导入 HTTP 边界', () => {
  let app: INestApplication;
  const imports = { upload: jest.fn<ImportPreviewService['upload']>(), get: jest.fn<ImportPreviewService['get']>(),
    cancel: jest.fn<ImportPreviewService['cancel']>() };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue({ authenticate: async () => identity })
      .overrideProvider(PrismaService).useValue({}).overrideProvider(ImportPreviewService).useValue(imports).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  it('解析前的导入错误响应也禁止缓存', async () => {
    const endpoint = `/imports/${id}/cancel`;
    for (const [path, body, expected] of [
      [endpoint, '{', 400],
      [endpoint, '{"version":1,"version":2}', 400],
      ['/imports', '{', 400],
      ['/imports', JSON.stringify({ x: 'x'.repeat(110000) }), 413],
    ] as const) {
      const response = await request(app.getHttpServer()).post(path).set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body).expect(expected);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(imports.upload).not.toHaveBeenCalled(); expect(imports.cancel).not.toHaveBeenCalled();
  });
  it('真实 HTTP 发送 XLSX 字节并传递可信身份', async () => {
    const file = readFileSync('test/imports/fixtures/wechat-sanitized.xlsx');
    imports.upload.mockResolvedValueOnce({ id, state: 'preview_ready', version: 1, createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-02T00:00:00.000Z', duplicateDetection: 'unavailable', confirmationAvailable: false });
    const res = await request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('Content-Type', mime).send(file).expect(201);
    expect(res.body.data.confirmationAvailable).toBe(false);
    expect(imports.upload).toHaveBeenCalledWith(identity, key, file, expect.any(AbortSignal));
    expect(res.headers['cache-control']).toBe('no-store');
  });
  it('未登录和伪造归属均不能上传', async () => {
    await request(app.getHttpServer()).post('/imports').set('Idempotency-Key', key).set('Content-Type', mime).send(Buffer.from('x')).expect(401);
    await request(app.getHttpServer()).post('/imports?userId=victim').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('Content-Type', mime).send(Buffer.from('x')).expect(400);
    expect(imports.upload).not.toHaveBeenCalled();
  });
  it('拒绝不支持的上传类型和缺少幂等键', async () => {
    await request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`).set('Content-Type', mime).send(Buffer.from('x')).expect(400);
    await request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key)
      .set('Content-Type', 'application/json').send({ ownerId: 'victim' }).expect(400);
    expect(imports.upload).not.toHaveBeenCalled();
  });
  it.each([
    ['INVALID_FILE', 400, 'IMPORT_FILE_INVALID'], ['UNSUPPORTED_FORMAT', 400, 'IMPORT_FORMAT_UNSUPPORTED'],
    ['AMBIGUOUS_TABLE', 400, 'IMPORT_FORMAT_UNSUPPORTED'], ['UNSAFE_WORKBOOK', 400, 'IMPORT_UNSAFE'],
    ['RESOURCE_LIMIT', 400, 'IMPORT_RESOURCE_LIMIT'], ['PARSER_BUSY', 503, 'SERVICE_UNAVAILABLE'],
    ['PARSER_TIMEOUT', 503, 'SERVICE_UNAVAILABLE'], ['PARSER_CANCELLED', 503, 'SERVICE_UNAVAILABLE'],
    ['WORKER_FAILED', 503, 'SERVICE_UNAVAILABLE'],
  ] as const)('解析失败 %s 返回固定安全状态及错误码', async (code, status, expected) => {
    imports.upload.mockRejectedValueOnce(new ImportParseError(code as ImportFailureCode));
    const response = await request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('Content-Type', mime).send(Buffer.from('test')).expect(status);
    expect(response.body.error.code).toBe(expected);
    expect(response.headers['cache-control']).toBe('no-store');
  });
  it('预览拒绝未知查询字段，取消拒绝伪造归属', async () => {
    await request(app.getHttpServer()).get(`/imports/${id}?version=1&userId=victim`).set('Authorization', `Bearer ${token}`).expect(400);
    await request(app.getHttpServer()).post(`/imports/${id}/cancel`).set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).send({ version: 1, userId: 'victim' }).expect(400);
    await request(app.getHttpServer()).post(`/imports/${id}/cancel`).set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('Content-Type', 'application/json').send('{"version":1,"ver\\u0073ion":1}').expect(400);
    await request(app.getHttpServer()).post(`/imports/${id}/cancel?userId=victim`).set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).send({ version: 1 }).expect(400);
    expect(imports.get).not.toHaveBeenCalled(); expect(imports.cancel).not.toHaveBeenCalled();
  });
});
