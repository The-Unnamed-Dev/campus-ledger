import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import request from 'supertest';
import { SessionGuard } from '../../src/auth/session.guard.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { LedgerController } from '../../src/ledger/ledger.controller.js';
import { validateRawLedgerBody } from '../../src/ledger/ledger-ingress.js';
import { toErrorResponse } from '../../src/common/http/all-exceptions.filter.js';
import { LedgerProblem } from '../../src/ledger/ledger-problem.js';
import type { LedgerDeleteResult, LedgerEntryResult } from '../../src/ledger/ledger-store.js';
import { LedgerService } from '../../src/ledger/ledger.service.js';

describe('raw ledger JSON boundary', () => {
  it('rejects duplicate and prototype members before JSON parsing loses them', () => {
    expect(() => validateRawLedgerBody(Buffer.from('{"amount":"1.00","amount":"2.00"}'))).toThrow(LedgerProblem);
    expect(() => validateRawLedgerBody(Buffer.from('{"constructor":"forged"}'))).toThrow(LedgerProblem);
  });
});

describe('添加记录 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const identity = { userId: 'user-id', sessionId: 'session-id' };
  const entry: LedgerEntryResult = {
    id: 'entry-id', amount: '12.30', direction: 'expense', categoryId: null,
    scene: null, source: 'manual',
    occurredOn: '2026-11-03', merchant: null, note: '午餐', version: 1,
    createdAt: '2026-11-03T12:00:00.000Z', updatedAt: '2026-11-03T12:00:00.000Z',
  };
  const sessions = { authenticate: jest.fn<SessionService['authenticate']>().mockResolvedValue(identity) };
  const ledger = { create: jest.fn<LedgerService['create']>().mockResolvedValue(entry) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [LedgerController],
      providers: [
        { provide: SessionService, useValue: sessions },
        { provide: LedgerService, useValue: ledger },
        { provide: APP_GUARD, useClass: SessionGuard },
      ],
    }).compile();
    app = module.createNestApplication({ rawBody: true }); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const valid = { amount: '12.3', direction: 'expense', categoryId: null, occurredOn: '2026-11-03', note: '午餐' };
  const post = (body: object = valid, key: string | null = 'k'.repeat(32)) => {
    let call = request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${token}`);
    if (key !== null) call = call.set('Idempotency-Key', key);
    return call.send(body);
  };

  it('使用可信会话身份返回 201 和统一 data 包装', async () => {
    const response = await post().expect(201);
    expect(response.body).toEqual({ data: entry });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(sessions.authenticate).toHaveBeenCalledWith(token);
    expect(ledger.create).toHaveBeenCalledWith(identity, 'k'.repeat(32), expect.objectContaining(valid));
  });

  it('带合法场景的创建请求通过原始 JSON 白名单并提交给服务', async () => {
    const withScene = { ...valid, scene: 'takeout' };
    const response = await post(withScene).expect(201);
    expect(response.body).toEqual({ data: entry });
    expect(ledger.create).toHaveBeenCalledWith(identity, 'k'.repeat(32),
      expect.objectContaining({ scene: 'takeout' }));
  });

  it('收入账目带场景返回约定错误码，且不调用记账服务', async () => {
    const response = await post({ ...valid, direction: 'income', scene: 'takeout' }).expect(400);
    expect(response.body.error.code).toBe('INVALID_SCENE');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it('只提交金额和方向即可进入快速模式', async () => {
    const quick = { amount: '12.3', direction: 'expense' };
    const response = await post(quick).expect(201);
    expect(response.body).toEqual({ data: entry });
    expect(ledger.create).toHaveBeenCalledWith(identity, 'k'.repeat(32), expect.objectContaining(quick));
    const dto = ledger.create.mock.calls[0]?.[2];
    expect(dto?.occurredOn).toBeUndefined();
    expect(dto?.categoryId).toBeUndefined();
    expect(dto?.note).toBeUndefined();
  });

  it.each([
    [{ direction: 'expense' }, 'INVALID_AMOUNT'],
    [{ amount: '12.30' }, 'INVALID_DIRECTION'],
    [{ amount: '12.30', direction: 'EXPENSE' }, 'INVALID_DIRECTION'],
  ])('快速模式缺字段或非法方向返回稳定错误码', async (body, code) => {
    const response = await post(body).expect(400);
    expect(response.body.error.code).toBe(code);
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it('rejects duplicate and prototype members over real HTTP before JSON parsing', async () => {
    const duplicate = await request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'r'.repeat(32))
      .set('Content-Type', 'application/json')
      .send('{"amount":"1.00","amount":"2.00","direction":"expense","occurredOn":"2026-11-03"}')
      .expect(400);
    expect(duplicate.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.create).not.toHaveBeenCalled();

    const prototype = await request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 's'.repeat(32))
      .set('Content-Type', 'application/json')
      .send('{"amount":"1.00","direction":"expense","occurredOn":"2026-11-03","constructor":"forged"}')
      .expect(400);
    expect(prototype.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it('缺少凭据时在调用账务服务前拒绝', async () => {
    const response = await request(app.getHttpServer()).post('/ledger/entries')
      .set('Idempotency-Key', 'k'.repeat(32)).send(valid).expect(401);
    expect(response.body.error.code).toBe('AUTHENTICATION_FAILED');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...valid, ownerId: 'victim' }, 'ownerId'],
    [{ ...valid, userId: 'victim' }, 'userId'],
    [{ ...valid, amount: 12.3 }, 'amount'],
    [{ ...valid, unknown: true }, 'unknown'],
  ])('未知、伪造或非法字段被全局校验拒绝', async (body, path) => {
    const response = await post(body).expect(400);
    expect(response.body.error.code).toBe(path === 'amount' ? 'INVALID_AMOUNT' : path === 'direction' ? 'INVALID_DIRECTION' : 'INVALID_REQUEST');
    if (path === 'amount') expect(response.body.error.details.map((item: { path: string }) => item.path)).toContain(path);
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it('rejects forged ownership query parameters', async () => {
    const response = await request(app.getHttpServer()).post('/ledger/entries?ownerId=victim')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32)).send(valid).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each([
    '{"amount":"1.00","am\\u006funt":"2.00","direction":"expense","occurredOn":"2026-11-03"}',
    '{"\\u0061mount":"1.00","am\\u006funt":"2.00","direction":"expense","occurredOn":"2026-11-03"}',
    '{"amount":"1.00","direction":"expense","occurredOn":"2026-11-03","\\u0063onstructor":"x"}',
    '{"amount":', '[]', 'null', '1', '"text"',
  ])('rejects ambiguous or non-object raw JSON: %s', async (body) => {
    const response = await request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32))
      .set('Content-Type', 'application/json').send(body).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(response.body.error.message).toBe('请求参数无效');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it('accepts a single escaped member and preserves quoted note content', async () => {
    const response = await request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32))
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ amount: '12.3', direction: 'expense', occurredOn: '2026-11-03', note: '"amount": {"a":1}' })
        .replace('"amount"', '"am\\u006funt"'))
      .expect(201);
    expect(response.body).toEqual({ data: entry });
    expect(ledger.create).toHaveBeenCalledWith(identity, 'k'.repeat(32), expect.objectContaining({ note: '"amount": {"a":1}' }));
  });

  it.each([
    [{ ...valid, note: 123 }, 'INVALID_REQUEST'],
    [{ ...valid, note: '\u0000' }, 'INVALID_REQUEST'],
    [{ ...valid, note: '\ud800' }, 'INVALID_REQUEST'],
    [{ ...valid, categoryId: 'invalid' }, 'INVALID_REQUEST'],
    [{ ...valid, occurredOn: '2026-02-29' }, 'INVALID_BUSINESS_DATE'],
    [{ ...valid, direction: 'invalid' }, 'INVALID_DIRECTION'],
    [{ ...valid, merchant: 'a\tb' }, 'INVALID_REQUEST'],     // TAB embedded (§6.2.9)
    [{ ...valid, merchant: '\t' }, 'INVALID_REQUEST'],       // TAB only, before trim
    [{ ...valid, merchant: '\n校内食堂' }, 'INVALID_REQUEST'], // leading LF, before trim
    [{ ...valid, merchant: '校内食堂\r' }, 'INVALID_REQUEST'], // trailing CR, before trim
    [{ ...valid, merchant: 'a\x7fb' }, 'INVALID_REQUEST'],   // DEL embedded
  ])('maps actual invalid ledger values to %s', async (body, code) => {
    const response = await post(body).expect(400);
    expect(response.body.error.code).toBe(code);
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each(([
    ['amount', 'INVALID_AMOUNT'],
    ['direction', 'INVALID_DIRECTION'],
    ['occurredOn', 'INVALID_BUSINESS_DATE'],
    ['categoryId', 'INVALID_REQUEST'],
    ['note', 'INVALID_REQUEST'],
  ] as const).flatMap(([field, code]) => ['array', 'object'].map((shape) => ({ field, code, shape }))))(
    '深层 $shape 类型的 $field 返回 $code 且不进入账务服务',
    async ({ field, code, shape }) => {
      const fields: Record<string, unknown> = { ...valid };
      delete fields[field];
      const nested = shape === 'array'
        ? '['.repeat(4000) + '"x"' + ']'.repeat(4000)
        : '{"value":'.repeat(4000) + '"x"' + '}'.repeat(4000);
      const body = `${JSON.stringify(fields).slice(0, -1)},"${field}":${nested}}`;
      expect(Buffer.byteLength(body)).toBeLessThan(100 * 1024);
      const response = await request(app.getHttpServer()).post('/ledger/entries')
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32))
        .set('Content-Type', 'application/json').send(body).expect(400);
      expect(response.body.error.code).toBe(code);
      expect(response.body.error.details).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: field }),
      ]));
      expect(ledger.create).not.toHaveBeenCalled();
    },
  );

  it('rejects non-JSON requests and invalid UTF-8', async () => {
    for (const [type, body] of [
      ['application/x-www-form-urlencoded', 'amount=1&direction=expense&occurredOn=2026-11-03'],
      ['application/json', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
    ] as const) {
      const response = await request(app.getHttpServer()).post('/ledger/entries')
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32))
        .set('Content-Type', type).send(body).expect(400);
      expect(response.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each(['LEDGER_RESULT_UNKNOWN', 'LEDGER_TEMPORARILY_UNAVAILABLE'])('does not expose internal text for %s', (code) => {
    const response = toErrorResponse(new HttpException({ code, message: 'PRIVATE_DIAGNOSTIC', details: { password: 'PRIVATE_DETAIL' } }, 503));
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe(code);
    expect(JSON.stringify(response)).not.toContain('PRIVATE');
    expect(response.body.error.message).toMatch(/记账/);
  });

  it.each([null, 'short', 'a'.repeat(129), 'a,b'.repeat(20)])('缺失或非法幂等键被拒绝', async (key) => {
    const response = await post(valid, key).expect(400);
    expect(response.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each([
    ['CATEGORY_UNAVAILABLE', 400],
    ['IDEMPOTENCY_CONFLICT', 409],
    ['REQUEST_IN_PROGRESS', 409],
    ['IDEMPOTENCY_RESULT_UNAVAILABLE', 409],
    ['LEDGER_TEMPORARILY_UNAVAILABLE', 503],
    ['LEDGER_RESULT_UNKNOWN', 503],
  ] as const)('稳定透传账务错误码 %s', async (code, status) => {
    ledger.create.mockRejectedValueOnce(new LedgerProblem(code));
    const response = await post().expect(status);
    expect(response.body.error.code).toBe(code);
  });
});

describe('编辑记录 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const entryId = 'e'.repeat(32);
  const identity = { userId: 'user-id', sessionId: 'session-id' };
  const updatedEntry: LedgerEntryResult = {
    id: entryId, amount: '20.00', direction: 'expense', categoryId: null,
    scene: null, source: 'manual',
    occurredOn: '2026-11-03', merchant: '校内食堂', note: '午餐', version: 2,
    createdAt: '2026-11-03T12:00:00.000Z', updatedAt: '2026-11-03T13:00:00.000Z',
  };
  const sessions = { authenticate: jest.fn<SessionService['authenticate']>().mockResolvedValue(identity) };
  const ledger = {
    create: jest.fn<LedgerService['create']>(),
    edit: jest.fn<LedgerService['edit']>().mockResolvedValue(updatedEntry),
    delete: jest.fn<LedgerService['delete']>(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [LedgerController],
      providers: [
        { provide: SessionService, useValue: sessions },
        { provide: LedgerService, useValue: ledger },
        { provide: APP_GUARD, useClass: SessionGuard },
      ],
    }).compile();
    app = module.createNestApplication({ rawBody: true }); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const patch = (body: object, key = 'k'.repeat(32)) =>
    request(app.getHttpServer()).patch(`/ledger/entries/${entryId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(body);

  it('编辑成功返回 200 和统一 data 包装', async () => {
    const response = await patch({ version: 1, amount: '20.00' }).expect(200);
    expect(response.body).toEqual({ data: updatedEntry });
    expect(ledger.edit).toHaveBeenCalledWith(identity, entryId, 'k'.repeat(32), expect.objectContaining({ clientVersion: 1 }));
  });

  it('带合法场景的编辑请求通过原始 JSON 白名单并提交给服务', async () => {
    const response = await patch({ version: 1, scene: 'dine_in' }).expect(200);
    expect(response.body).toEqual({ data: updatedEntry });
    expect(ledger.edit).toHaveBeenCalledWith(identity, entryId, 'k'.repeat(32),
      expect.objectContaining({ scene: 'dine_in' }));
  });

  it('缺少 version 时拒绝 400', async () => {
    const response = await patch({ amount: '20.00' }).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.edit).not.toHaveBeenCalled();
  });

  it('只有 version 没有任何内容字段时拒绝 400', async () => {
    const response = await patch({ version: 1 }).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.edit).not.toHaveBeenCalled();
  });

  it('未知字段被拒绝', async () => {
    const response = await patch({ version: 1, amount: '20.00', ownerId: 'victim' }).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.edit).not.toHaveBeenCalled();
  });

  it.each(['\t', '\n校内食堂', '校内食堂\r'])('编辑拒绝 trim 前的商户控制字符 %#', async (merchant) => {
    const response = await patch({ version: 1, merchant }).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.edit).not.toHaveBeenCalled();
  });

  it.each([
    ['LEDGER_VERSION_CONFLICT', 409],
    ['NOT_FOUND', 404],
    ['IDEMPOTENCY_CONFLICT', 409],
    ['LEDGER_TEMPORARILY_UNAVAILABLE', 503],
  ] as const)('稳定透传编辑错误码 %s', async (code, status) => {
    ledger.edit.mockRejectedValueOnce(new LedgerProblem(code));
    const response = await patch({ version: 1, amount: '10.00' }).expect(status);
    expect(response.body.error.code).toBe(code);
  });

  it('merchant: null 显式清空商户', async () => {
    await patch({ version: 1, merchant: null }).expect(200);
    const call = ledger.edit.mock.calls[0];
    expect(call?.[3]).toMatchObject({ merchant: null });
  });

  it('merchant 省略时保持原值（normalized 为 undefined）', async () => {
    await patch({ version: 1, amount: '20.00' }).expect(200);
    const call = ledger.edit.mock.calls[0];
    expect(call?.[3]).toMatchObject({ merchant: undefined });
  });

  it('categoryId: null 允许在编辑中清空分类', async () => {
    await patch({ version: 1, categoryId: null }).expect(200);
    const call = ledger.edit.mock.calls[0];
    expect(call?.[3]).toMatchObject({ categoryId: null });
  });
});

describe('删除记录 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const entryId = 'f'.repeat(32);
  const identity = { userId: 'user-id', sessionId: 'session-id' };
  const deleteResult: LedgerDeleteResult = { id: entryId, deleted: true };
  const sessions = { authenticate: jest.fn<SessionService['authenticate']>().mockResolvedValue(identity) };
  const ledger = {
    create: jest.fn<LedgerService['create']>(),
    edit: jest.fn<LedgerService['edit']>(),
    delete: jest.fn<LedgerService['delete']>().mockResolvedValue(deleteResult),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [LedgerController],
      providers: [
        { provide: SessionService, useValue: sessions },
        { provide: LedgerService, useValue: ledger },
        { provide: APP_GUARD, useClass: SessionGuard },
      ],
    }).compile();
    app = module.createNestApplication({ rawBody: true }); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const del = (version = '1', key = 'k'.repeat(32)) =>
    request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .set('X-Ledger-Version', version);

  it('删除成功返回 200 和最小结果', async () => {
    const response = await del().expect(200);
    expect(response.body).toEqual({ data: deleteResult });
    expect(ledger.delete).toHaveBeenCalledWith(identity, entryId, 'k'.repeat(32), 1);
  });

  it('缺少 X-Ledger-Version 时拒绝 400', async () => {
    const response = await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'k'.repeat(32)).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.delete).not.toHaveBeenCalled();
  });

  it('DELETE 携带非空 body 时拒绝 400', async () => {
    const response = await del().send({ version: 1 }).set('Content-Type', 'application/json').expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.delete).not.toHaveBeenCalled();
  });

  it('DELETE 携带 text/plain body 时拒绝 400', async () => {
    const response = await del().set('Content-Type', 'text/plain').send('version=1').expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['LEDGER_VERSION_CONFLICT', 409],
    ['NOT_FOUND', 404],
    ['IDEMPOTENCY_CONFLICT', 409],
    ['LEDGER_TEMPORARILY_UNAVAILABLE', 503],
  ] as const)('稳定透传删除错误码 %s', async (code, status) => {
    ledger.delete.mockRejectedValueOnce(new LedgerProblem(code));
    const response = await del().expect(status);
    expect(response.body.error.code).toBe(code);
  });
});
