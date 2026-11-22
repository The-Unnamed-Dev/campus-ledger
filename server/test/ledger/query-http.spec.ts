import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { NotFoundException, ServiceUnavailableException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import request from 'supertest';
import { SessionGuard } from '../../src/auth/session.guard.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { LedgerQueryController } from '../../src/ledger/ledger-query.controller.js';
import { LedgerQueryService } from '../../src/ledger/ledger-query.service.js';

describe('账单查询 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url'), id = 'a'.repeat(32);
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const entry = { id, amount: '12.30', direction: 'expense' as const, categoryId: null,
    scene: null, source: 'manual' as const, installment: null,
    occurredOn: '2026-11-04', merchant: null, note: '午餐', version: 1,
    createdAt: '2026-11-04T00:00:00.000Z', updatedAt: '2026-11-04T00:00:00.000Z' };
  const page = { items: [entry], nextCursor: null, totalCount: 1,
    totals: { income: '0.00', expense: '12.30', balance: '-12.30' } };
  const sessions = { authenticate: jest.fn<SessionService['authenticate']>() };
  const ledger = { list: jest.fn<LedgerQueryService['list']>(), detail: jest.fn<LedgerQueryService['detail']>() };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers: [LedgerQueryController], providers: [
      { provide: LedgerQueryService, useValue: ledger }, { provide: SessionService, useValue: sessions },
      { provide: APP_GUARD, useClass: SessionGuard },
    ] }).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    jest.resetAllMocks(); sessions.authenticate.mockResolvedValue(identity);
    ledger.list.mockResolvedValue(page); ledger.detail.mockResolvedValue(entry);
  });
  const get = (path = '') => request(app.getHttpServer()).get(`/ledger/entries${path}`).set('Authorization', `Bearer ${token}`);
  it('返回统一 data 包装和 no-store，使用可信身份', async () => {
    const response = await get('?from=2026-11-01&to=2026-12-01&direction=expense&categoryId=uncategorized&limit=2').expect(200);
    expect(response.body).toEqual({ data: page }); expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data.totalCount).toBe(1);
    expect(response.body.data.items[0]).toMatchObject({ scene: null, source: 'manual', installment: null });
    expect(ledger.list).toHaveBeenCalledWith(identity, { from: '2026-11-01', to: '2026-12-01', direction: 'expense', categoryId: null, limit: 2 });
    expect((await get(`/${id}`).expect(200)).body).toEqual({ data: entry });
    expect(ledger.detail).toHaveBeenCalledWith(identity, id);
  });
  it.each(['?userId=victim', '?ownerId=victim', '?constructor=x', '?__proto__=x', '?limit=2&limit=3', '?limit[x]=2',
    '?categoryId[]=x', `/${id}?userId=victim`, '/invalid-id'])('在调用查询服务前拒绝非法成员：%s', async (path) => {
    expect((await get(path).expect(400)).body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.list).not.toHaveBeenCalled(); expect(ledger.detail).not.toHaveBeenCalled();
  });
  it('拒绝 GET 请求体中的伪造归属', async () => {
    expect((await get().send({ userId: 'victim' }).expect(400)).body.error.code).toBe('INVALID_REQUEST');
    expect(ledger.list).not.toHaveBeenCalled();
  });
  it('非 JSON 的 GET 请求体也不能被静默忽略', async () => {
    await get().set('Content-Type', 'text/plain').send('ownerId=victim').expect(400);
    await get(`/${id}`).set('Content-Type', 'text/plain').send('userId=victim').expect(400);
    expect(ledger.list).not.toHaveBeenCalled(); expect(ledger.detail).not.toHaveBeenCalled();
  });
  it('缺少、撤销或失效会话拒绝，503 不冒充空账本', async () => {
    await request(app.getHttpServer()).get('/ledger/entries').expect(401);
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await get().expect(401); expect(ledger.list).not.toHaveBeenCalled();
    ledger.list.mockRejectedValueOnce(new ServiceUnavailableException());
    const failure = await get().expect(503); expect(failure.body.data).toBeUndefined();
    expect(failure.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });
  it('他人账单与不存在账单采用相同 404 语义', async () => {
    ledger.detail.mockRejectedValue(new NotFoundException('账单不存在'));
    const first = await get(`/${id}`).expect(404), second = await get(`/${'b'.repeat(32)}`).expect(404);
    expect(first.body).toEqual(second.body); expect(first.body.error.code).toBe('NOT_FOUND');
  });
});
