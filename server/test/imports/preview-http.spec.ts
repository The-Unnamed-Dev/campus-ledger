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
import { ImportConfirmService } from '../../src/imports/import-confirm.service.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const id = 'a'.repeat(32), key = 'k'.repeat(32), token = randomBytes(32).toString('base64url');
const identity = { userId: 'trusted-user', sessionId: 'trusted-session' };

describe('导入 HTTP 边界', () => {
  let app: INestApplication;
  const imports = { upload: jest.fn<ImportPreviewService['upload']>(), get: jest.fn<ImportPreviewService['get']>(),
    cancel: jest.fn<ImportPreviewService['cancel']>(), updateRow: jest.fn<ImportPreviewService['updateRow']>(),
    applyDefaults: jest.fn<ImportPreviewService['applyDefaults']>(),
    bulkSkip: jest.fn<ImportPreviewService['bulkSkip']>() };
  const confirms = { confirm: jest.fn<ImportConfirmService['confirm']>() };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue({ authenticate: async () => identity })
      .overrideProvider(PrismaService).useValue({}).overrideProvider(ImportPreviewService).useValue(imports)
      .overrideProvider(ImportConfirmService).useValue(confirms).compile();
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
  describe('确认 HTTP 输入', () => {
    const post = (body: string) => request(app.getHttpServer()).post(`/imports/${id}/confirm`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('Content-Type', 'application/json').send(body);
    it('只传递服务端身份、批次、版本和操作键', async () => {
      confirms.confirm.mockResolvedValueOnce({ id, version: 3, entries: [] });
      await post('{"version":2}').expect(201);
      expect(confirms.confirm).toHaveBeenCalledWith(identity, id, 2, key);
    });
    it.each(['{"version":2,"version":3}', '{"version":2,"ver\\u0073ion":3}',
      '{"version":2,"rows":[]}', '{"version":"2"}', '[]', '{'])('拒绝伪造、重复或非法的请求体', async (body) => {
      await post(body).expect(400);
      expect(confirms.confirm).not.toHaveBeenCalled();
    });
    it('拒绝非 JSON、查询参数与缺少幂等键', async () => {
      await request(app.getHttpServer()).post(`/imports/${id}/confirm`).set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key).set('Content-Type', 'text/plain').send('{"version":2}').expect(400);
      await request(app.getHttpServer()).post(`/imports/${id}/confirm?userId=other`).set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', key).send({ version: 2 }).expect(400);
      await request(app.getHttpServer()).post(`/imports/${id}/confirm`).set('Authorization', `Bearer ${token}`).send({ version: 2 }).expect(400);
      expect(confirms.confirm).not.toHaveBeenCalled();
    });
  });
  describe('批量默认决策 HTTP 输入', () => {
    const post = (body: string) => request(app.getHttpServer()).post(`/imports/${id}/apply-defaults`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('Content-Type', 'application/json').send(body);
    it('只传递服务端身份、批次、版本和操作键', async () => {
      imports.applyDefaults.mockResolvedValueOnce({ id, version: 3, applied: 48 });
      const response = await post('{"version":2}').expect(201);
      expect(response.body.data).toEqual({ id, version: 3, applied: 48 });
      expect(imports.applyDefaults).toHaveBeenCalledWith(identity, id, 2, key);
      expect(response.headers['cache-control']).toBe('no-store');
    });
    it.each(['{"version":2,"version":3}', '{"version":"2"}', '{"version":2,"rows":[]}', '[]', '{'])(
      '拒绝伪造、重复或非法的请求体', async (body) => {
        await post(body).expect(400);
        expect(imports.applyDefaults).not.toHaveBeenCalled();
      });
    it('拒绝查询参数与缺少幂等键', async () => {
      await request(app.getHttpServer()).post(`/imports/${id}/apply-defaults?userId=other`)
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ version: 2 }).expect(400);
      await request(app.getHttpServer()).post(`/imports/${id}/apply-defaults`)
        .set('Authorization', `Bearer ${token}`).send({ version: 2 }).expect(400);
      expect(imports.applyDefaults).not.toHaveBeenCalled();
    });
  });
  describe('批量跳过 HTTP 输入', () => {
    const post = (body: string) => request(app.getHttpServer()).post(`/imports/${id}/rows/bulk-skip`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('Content-Type', 'application/json').send(body);
    it('不传 ordinals 表示跳过整份待处理列表', async () => {
      imports.bulkSkip.mockResolvedValueOnce({ id, version: 3, skipped: 106 });
      const response = await post('{"version":2}').expect(201);
      expect(response.body.data).toEqual({ id, version: 3, skipped: 106 });
      expect(imports.bulkSkip).toHaveBeenCalledWith(identity, id, 2, key, undefined, undefined);
    });
    it('传 ordinals 时原样交给服务层', async () => {
      imports.bulkSkip.mockResolvedValueOnce({ id, version: 3, skipped: 2 });
      await post('{"version":2,"ordinals":[1,5]}').expect(201);
      expect(imports.bulkSkip).toHaveBeenLastCalledWith(identity, id, 2, key, [1, 5], undefined);
    });
    it('传 except 表示全选后取消的那几行', async () => {
      imports.bulkSkip.mockResolvedValueOnce({ id, version: 3, skipped: 104 });
      await post('{"version":2,"except":[19,21]}').expect(201);
      expect(imports.bulkSkip).toHaveBeenLastCalledWith(identity, id, 2, key, undefined, [19, 21]);
    });
    it('ordinals 与 except 同时出现直接拒绝', async () => {
      await post('{"version":2,"ordinals":[1],"except":[2]}').expect(400);
    });
    it.each(['{"version":2,"ordinals":[]}', '{"version":2,"ordinals":[1,1]}', '{"version":2,"ordinals":["1"]}',
      '{"version":2,"ordinals":-1}', '{"version":"2"}', '[]', '{'])('拒绝非法请求体', async (body) => {
      await post(body).expect(400);
    });
    it('拒绝查询参数与缺少幂等键', async () => {
      await request(app.getHttpServer()).post(`/imports/${id}/rows/bulk-skip?userId=other`)
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ version: 2 }).expect(400);
      await request(app.getHttpServer()).post(`/imports/${id}/rows/bulk-skip`)
        .set('Authorization', `Bearer ${token}`).send({ version: 2 }).expect(400);
    });
  });
  it('按页码读取预览时使用可信身份，并保留原偏移参数', async () => {
    const get = (query: string) => request(app.getHttpServer()).get(`/imports/${id}?version=1&${query}`)
      .set('Authorization', `Bearer ${token}`);
    await get('offset=20&limit=20').expect(200);
    expect(imports.get).toHaveBeenLastCalledWith(identity, id, 1, { offset: 20, limit: 20 });
    await get('page=2&limit=20&filter=review').expect(200);
    expect(imports.get).toHaveBeenLastCalledWith(identity, id, 1, { number: 2, limit: 20, filter: 'review' });
    await get('page=1&limit=20&filter=auto').expect(200);
    expect(imports.get).toHaveBeenLastCalledWith(identity, id, 1, { number: 1, limit: 20, filter: 'auto' });
    for (const query of ['page=0', 'page=501&limit=20', 'page=1&offset=0', 'page=1&filter=review&filter=all', 'filter=review']) {
      await get(query).expect(400);
    }
    expect(imports.get).toHaveBeenCalledTimes(3);
  });
  describe('逐行审阅 PATCH', () => {
    const patch = (body: unknown, path = `/imports/${id}/rows/3`) => request(app.getHttpServer()).patch(path)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('Content-Type', 'application/json')
      .send(typeof body === 'string' ? body : JSON.stringify(body));
    const base = { version: 2, source: { sheet: '账单', row: 18 } };
    it('严格解析后把规范化修正与可信身份交给服务', async () => {
      imports.updateRow.mockResolvedValueOnce({ id, ordinal: 3, version: 3 });
      const response = await patch({ ...base, corrections: { amount: '12.3', direction: 'income', occurredOn: '2026-01-02',
        merchant: ' 商户 ', note: '', categoryId: null }, duplicateOverride: true, decision: 'include' }).expect(200);
      expect(response.body.data).toEqual({ id, ordinal: 3, version: 3 });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(imports.updateRow).toHaveBeenCalledWith(identity, id, 3, key, { ...base,
        corrections: { amountMinor: '1230', direction: 'income', occurredOn: '2026-01-02', merchant: '商户', note: null, categoryId: null },
        duplicateOverride: true, decision: 'include' });
    });
    it('清空修正与单独决策均可提交', async () => {
      imports.updateRow.mockResolvedValue({ id, ordinal: 3, version: 3 });
      await patch({ ...base, corrections: null }).expect(200);
      expect(imports.updateRow).toHaveBeenLastCalledWith(identity, id, 3, key, { ...base, corrections: null });
      await patch({ ...base, decision: 'skip' }).expect(200);
      expect(imports.updateRow).toHaveBeenLastCalledWith(identity, id, 3, key, { ...base, decision: 'skip' });
    });
    it('保存别名开关通过完整原始 JSON 接收边界，并返回可核对保存结果', async () => {
      imports.updateRow.mockResolvedValue({ id, ordinal: 3, version: 3, merchantAlias: { outcome: 'created', version: 1 } });
      const response = await patch({ ...base, corrections: { merchant: ' 学校食堂 ' }, saveMerchantAlias: true }).expect(200);
      expect(response.body.data.merchantAlias).toEqual({ outcome: 'created', version: 1 });
      expect(imports.updateRow).toHaveBeenLastCalledWith(identity, id, 3, key, {
        ...base, corrections: { merchant: '学校食堂' }, saveMerchantAlias: true });
      imports.updateRow.mockClear();
      await patch('{"version":2,"source":{"sheet":"账单","row":18},"corrections":{"merchant":"学校食堂"},"saveMerchantAlias":true,"saveMerchantAlias":false}').expect(400);
      expect(imports.updateRow).not.toHaveBeenCalled();
    });
    it.each([
      ['未声明字段', { ...base, decision: 'skip', userId: 'victim' }],
      ['缺少版本', { source: base.source, decision: 'skip' }],
      ['字符串版本', { ...base, version: '2', decision: 'skip' }],
      ['缺少行定位', { version: 2, decision: 'skip' }],
      ['行定位多字段', { ...base, source: { ...base.source, ordinal: 3 }, decision: 'skip' }],
      ['行号非法', { ...base, source: { sheet: '账单', row: 0 }, decision: 'skip' }],
      ['没有任何变更', base],
      ['未知决策', { ...base, decision: 'maybe' }],
      ['覆盖非布尔', { ...base, duplicateOverride: 'true' }],
      ['修正未知字段', { ...base, corrections: { amountMinor: '100' } }],
      ['修正空对象', { ...base, corrections: {} }],
      ['数组体', [base]],
      ['修正内重复字段', '{"version":2,"source":{"sheet":"账单","row":18},"corrections":{"amount":"1.00","amount":"9.00"}}'],
      ['行定位内重复字段', '{"version":2,"source":{"sheet":"账单","row":1,"row":18},"decision":"skip"}'],
      ['非 JSON 类型', 'version=2'],
      ['重复字段', '{"version":2,"version":3,"source":{"sheet":"账单","row":18},"decision":"skip"}'],
    ])('拒绝%s', async (_name, body) => {
      const response = await patch(body).expect(400);
      expect(['INVALID_REQUEST', 'VALIDATION_ERROR']).toContain(response.body.error.code);
      expect(imports.updateRow).not.toHaveBeenCalled();
    });
    it.each([
      [{ amount: '1.000' }, 'INVALID_AMOUNT'], [{ amount: '10000000000.00' }, 'INVALID_AMOUNT'], [{ amount: 1 }, 'INVALID_AMOUNT'],
      [{ occurredOn: '2026-02-30' }, 'INVALID_BUSINESS_DATE'], [{ direction: '收入' }, 'INVALID_DIRECTION'],
      [{ merchant: 'm'.repeat(101) }, 'INVALID_REQUEST'], [{ note: 'n'.repeat(501) }, 'INVALID_REQUEST'],
    ])('修正 %p 返回 %s 且不调用服务', async (corrections, expected) => {
      const response = await patch({ ...base, corrections }).expect(400);
      expect(response.body.error.code).toBe(expected);
      expect(imports.updateRow).not.toHaveBeenCalled();
    });
    it('拒绝非法批次、行序号、查询参数、缺少幂等键和未登录', async () => {
      await patch({ ...base, decision: 'skip' }, '/imports/not-a-batch/rows/3').expect(400);
      await patch({ ...base, decision: 'skip' }, `/imports/${id}/rows/-1`).expect(400);
      await patch({ ...base, decision: 'skip' }, `/imports/${id}/rows/10000`).expect(400);
      await patch({ ...base, decision: 'skip' }, `/imports/${id}/rows/03`).expect(400);
      await patch({ ...base, decision: 'skip' }, `/imports/${id}/rows/3?userId=victim`).expect(400);
      await request(app.getHttpServer()).patch(`/imports/${id}/rows/3`).set('Authorization', `Bearer ${token}`)
        .send({ ...base, decision: 'skip' }).expect(400);
      await request(app.getHttpServer()).patch(`/imports/${id}/rows/3`).set('Idempotency-Key', key)
        .send({ ...base, decision: 'skip' }).expect(401);
      expect(imports.updateRow).not.toHaveBeenCalled();
    });
  });
});
