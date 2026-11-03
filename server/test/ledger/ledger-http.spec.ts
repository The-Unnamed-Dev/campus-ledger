import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import request from 'supertest';
import { SessionGuard } from '../../src/auth/session.guard.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { LedgerController } from '../../src/ledger/ledger.controller.js';
import { LedgerProblem } from '../../src/ledger/ledger-problem.js';
import type { LedgerEntryResult } from '../../src/ledger/ledger-store.js';
import { LedgerService } from '../../src/ledger/ledger.service.js';

describe('添加记录 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const identity = { userId: 'user-id', sessionId: 'session-id' };
  const entry: LedgerEntryResult = {
    id: 'entry-id', amount: '12.30', direction: 'expense', categoryId: null,
    occurredOn: '2026-11-03', note: '午餐',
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
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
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
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details.map((item: { path: string }) => item.path)).toContain(path);
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each([null, 'short', 'a'.repeat(129), 'a,b'.repeat(20)])('缺失或非法幂等键被拒绝', async (key) => {
    const response = await post(valid, key).expect(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details).toEqual([
      { path: 'Idempotency-Key', constraints: ['idempotencyKeyFormat'] },
    ]);
    expect(ledger.create).not.toHaveBeenCalled();
  });

  it.each([
    ['CATEGORY_UNAVAILABLE', 400],
    ['IDEMPOTENCY_CONFLICT', 409],
    ['REQUEST_IN_PROGRESS', 409],
    ['IDEMPOTENCY_RESULT_UNAVAILABLE', 409],
  ] as const)('稳定透传账务错误码 %s', async (code, status) => {
    ledger.create.mockRejectedValueOnce(new LedgerProblem(code));
    const response = await post().expect(status);
    expect(response.body.error.code).toBe(code);
  });
});
