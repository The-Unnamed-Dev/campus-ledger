import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { configureApp } from '../../src/bootstrap.js';
import { PointsService } from '../../src/engagement/points.service.js';
import { EngagementWorker } from '../../src/engagement/engagement.module.js';

describe('积分接口鉴权、输入及统一出口', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url'), key = randomBytes(24).toString('base64url');
  const identity = { userId: 'a'.repeat(32), sessionId: 'b'.repeat(32) };
  const authenticate = jest.fn(async () => identity);
  const points = { summary: jest.fn(async () => ({ balance: '0' })), checkIn: jest.fn(async () => ({ granted: true })), entries: jest.fn(async () => ({ items: [] })),
    importReward: jest.fn(async () => ({ state: 'pending' })) };
  const get = (path: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`);
  const post = (body: object, id = key) => request(app.getHttpServer()).post('/engagement/check-ins').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', id).send(body);
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(SessionService).useValue({ authenticate })
      .overrideProvider(PointsService).useValue(points).overrideProvider(EngagementWorker).useValue({}).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  it('摘要和流水绑定可信身份、禁止缓存，签到返回 200', async () => {
    expect((await get('/engagement/summary').expect(200)).headers['cache-control']).toBe('no-store');
    expect(points.summary).toHaveBeenCalledWith(identity);
    await get('/engagement/points/entries?limit=100').expect(200);
    expect(points.entries).toHaveBeenCalledWith(identity, 100, undefined, false);
    await get('/engagement/points/entries').set('X-Points-Entry-Reasons', 'campus_season').expect(200);
    expect(points.entries).toHaveBeenCalledWith(identity, 20, undefined, true);
    await post({ businessDay: '2026-11-23', rulesVersion: 'points-v1' }).expect(200);
    expect(points.checkIn).toHaveBeenCalledWith(identity, key, { businessDay: '2026-11-23', rulesVersion: 'points-v1' });
  });
  it.each(['/engagement/summary?userId=victim', '/engagement/points/entries?userId=victim',
    '/engagement/points/entries?limit=0', '/engagement/points/entries?limit=101', '/engagement/points/entries?limit=1.5',
    '/engagement/points/entries?limit=20&limit=20', '/engagement/points/entries?cursor=',
  ])('拒绝非法查询 %s', async path => { await get(path).expect(400); expect(points.entries).not.toHaveBeenCalled(); expect(points.summary).not.toHaveBeenCalled(); });
  it('GET 请求体、未知字段、奖励伪造与非法键在业务调用前拒绝', async () => {
    await get('/engagement/summary').send({}).expect(400);
    await post({ businessDay: '2026-11-23', rulesVersion: 'points-v1', reward: 999 }).expect(400);
    await post({ businessDay: '2026-11-23', rulesVersion: 'points-v1' }, '').expect(400);
    expect(points.checkIn).not.toHaveBeenCalled();
  });
  it('无登录或已撤销会话均拒绝', async () => {
    await request(app.getHttpServer()).get('/engagement/summary').expect(401);
    authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await get('/engagement/summary').expect(401); expect(points.summary).not.toHaveBeenCalled();
  });
  it('批次奖励只读接口绑定可信身份、拒绝伪造查询和请求体', async () => {
    const batchId = 'c'.repeat(32), path = `/engagement/imports/${batchId}`;
    expect((await get(path).expect(200)).headers['cache-control']).toBe('no-store');
    expect(points.importReward).toHaveBeenCalledWith(identity, batchId);
    points.importReward.mockClear();
    for (const invalid of [path + '?userId=other', path + '?reward=20', '/engagement/imports/invalid']) await get(invalid).expect(400);
    await get(path).send({}).expect(400);
    await request(app.getHttpServer()).get(path).expect(401);
    expect(points.importReward).not.toHaveBeenCalled();
  });
});
