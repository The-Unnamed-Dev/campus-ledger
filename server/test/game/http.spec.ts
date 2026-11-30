import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { GAME_CAPABILITY, GAME_WEATHER_READS } from '../../src/game/game-runtime.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

describe('青禾校园 HTTP 契约', () => {
  let app: INestApplication;
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const token = randomBytes(32).toString('base64url');
  const capability = { enabled: false };
  const transaction = jest.fn(async () => { throw new Error('should not open a transaction'); });
  const weatherTransaction = jest.fn(async () => ({ weather: 'cloudy' }));
  const sessions = { authenticate: jest.fn(async () => identity), authorizeWrite: jest.fn(async () => {}) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue({ $transaction: transaction })
      .overrideProvider(GAME_WEATHER_READS).useValue({ $transaction: weatherTransaction })
      .overrideProvider(GAME_CAPABILITY).useValue(capability).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });
  afterAll(async () => app?.close());
  beforeEach(() => jest.clearAllMocks());

  const auth = (call: request.Test) => call.set('Authorization', `Bearer ${token}`);

  it('未登录返回 401，不触达数据库', async () => {
    await request(app.getHttpServer()).get('/game/campus').expect(401);
    await request(app.getHttpServer()).post('/game/builds/sync').expect(401);
    expect(transaction).not.toHaveBeenCalled();
    expect(weatherTransaction).not.toHaveBeenCalled();
  });

  it('开关关闭时返回 503 GAME_UNAVAILABLE 与 no-store', async () => {
    for (const call of [() => request(app.getHttpServer()).get('/game/campus'),
      () => request(app.getHttpServer()).post('/game/builds/sync')]) {
      const response = await auth(call()).expect(503);
      expect(response.body).toEqual({ error: { code: 'GAME_UNAVAILABLE', message: '青禾校园暂未开放' } });
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(weatherTransaction).not.toHaveBeenCalled();
  });

  it('兑换要求本人会话、原始 JSON 正整数、唯一字段和幂等键', async () => {
    const endpoint = () => request(app.getHttpServer()).post('/game/exchanges');
    await endpoint().send({ points: 1 }).expect(401);
    for (const body of ['{"points":0}', '{"points":1.1}', '{"points":1.0000000000000001}',
      '{"points":"1"}', '{"points":1,"points":2}', '{"points":1,"userId":"other"}']) {
      const result = await auth(endpoint()).set('Idempotency-Key', 'k'.repeat(48)).type('json').send(body).expect(400);
      expect(result.body.error.code).toBe('VALIDATION_ERROR');
      expect(result.headers['cache-control']).toBe('no-store');
    }
    const missingKey = await auth(endpoint()).send({ points: 1 }).expect(400);
    expect(missingKey.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    await auth(endpoint()).set('Idempotency-Key', 'k'.repeat(48)).send({ points: 1 }).expect(503);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('拒绝查询参数与非空请求体，客户端不能指定账目或归属', async () => {
    capability.enabled = true;
    try {
      await auth(request(app.getHttpServer()).get('/game/campus?userId=other')).expect(400);
      await auth(request(app.getHttpServer()).post('/game/builds/sync?entryId=x')).expect(400);
      const body = await auth(request(app.getHttpServer()).post('/game/builds/sync')).send({ entryIds: ['x'] }).expect(400);
      expect(body.body.error.code).toBe('VALIDATION_ERROR');
      await auth(request(app.getHttpServer()).post('/game/builds/sync')).send([]).expect(400);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      capability.enabled = false;
    }
  });

  it('入住、派工、领取验证可信会话、幂等键和原始请求体', async () => {
    const id = 'a'.repeat(32);
    const key = 'k'.repeat(48);
    const residence = () => request(app.getHttpServer()).post(`/game/citizens/${id}/residence`);
    const job = () => request(app.getHttpServer()).put(`/game/citizens/${id}/job`);
    const collect = () => request(app.getHttpServer()).post('/game/collect');
    for (const call of [residence, job, collect]) await call().expect(401);
    for (const call of [residence, collect]) {
      const missing = await auth(call()).expect(400);
      expect(missing.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
      await auth(call()).set('Idempotency-Key', key).send({}).expect(400);
      await auth(call()).set('Idempotency-Key', key).expect(503);
    }
    for (const payload of ['{}', '[]', '{"buildingId":1}', '{"buildingId":"null"}',
      '{"buildingId":null,"buildingId":null}', '{"buildingId":null,"userId":"other"}']) {
      const result = await auth(job()).set('Idempotency-Key', key).type('json').send(payload).expect(400);
      expect(result.body.error.code).toBe('VALIDATION_ERROR');
      expect(result.headers['cache-control']).toBe('no-store');
    }
    await auth(job()).set('Idempotency-Key', key).type('text').send('{"buildingId":null}').expect(400);
    await auth(job()).set('Idempotency-Key', key).send({ buildingId: null }).expect(503);
    await auth(job()).set('Idempotency-Key', key).send({ buildingId: id }).expect(503);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('JSON 解析器不处理的请求体同样拒绝，解析失败的 400 也带 no-store', async () => {
    capability.enabled = true;
    try {
      const sync = () => auth(request(app.getHttpServer()).post('/game/builds/sync'));
      for (const [type, payload] of [['text/plain', 'entryId=x'], ['application/x-www-form-urlencoded', 'entryId=x'],
        ['application/octet-stream', 'x'], ['text/plain', '{}']]) {
        const response = await sync().set('Content-Type', type!).send(payload!).expect(400);
        expect(response.body.error.code).toBe('VALIDATION_ERROR');
        expect(response.headers['cache-control']).toBe('no-store');
      }
      const malformed = await sync().set('Content-Type', 'application/json').send('{"entryIds":').expect(400);
      expect(malformed.headers['cache-control']).toBe('no-store');
      const campus = await auth(request(app.getHttpServer()).get('/game/campus'))
        .set('Content-Type', 'application/json').send('{').expect(400);
      expect(campus.headers['cache-control']).toBe('no-store');
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      capability.enabled = false;
    }
  });

  it('无请求体或 JSON 空对象可以补建', async () => {
    capability.enabled = true;
    transaction.mockImplementation(async () => ({ built: [], landFull: false, campus: {} }) as never);
    try {
      await auth(request(app.getHttpServer()).post('/game/builds/sync')).expect(200);
      await auth(request(app.getHttpServer()).post('/game/builds/sync')).send({}).expect(200);
      expect(weatherTransaction).toHaveBeenCalledTimes(2);
      expect(transaction).toHaveBeenCalledTimes(2);
    } finally {
      capability.enabled = false;
      transaction.mockReset();
      transaction.mockImplementation(async () => { throw new Error('should not open a transaction'); });
    }
  });
});
