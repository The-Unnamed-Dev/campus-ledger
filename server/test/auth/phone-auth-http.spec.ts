import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AUTH_CONFIG } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { PhoneAuthController } from '../../src/auth/phone-auth.controller.js';
import { PhoneAuthService } from '../../src/auth/phone-auth.service.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { RegistrationGuard } from '../../src/auth/registration.controller.js';
import { SessionGuard } from '../../src/auth/session.guard.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';

const challengeId = 'a'.repeat(32), oldChallengeId = 'b'.repeat(32), newChallengeId = 'c'.repeat(32);
const challenge = { challengeId, expiresAt: '2026-11-19T00:05:00.000Z', retryAfterSeconds: 60 };
const registration = { account: ' Student_7 ', password: 'fresh pear orchard', phone: '13800138000' };
const reset = { account: registration.account, phone: registration.phone };
const proof = { challengeId, code: '000007' };
const password = { oldPassword: 'previous apple orchard' };
const update = { newPassword: 'current peach orchard' };
const binding = { ...password, phone: registration.phone };
const rebind = { ...password, newPhone: registration.phone };
const oldProof = { oldChallengeId, oldCode: '000009' };
const key = 'K'.repeat(32);
const token = Buffer.alloc(32, 1).toString('base64url');
const identity = { userId: 'a'.repeat(32), sessionId: 'b'.repeat(32), securityVersion: 1 };

const service = {
  issueRegistration: jest.fn(async () => challenge),
  register: jest.fn(async () => ({ registered: true })),
  issueReset: jest.fn(async () => challenge),
  reset: jest.fn(async () => ({ reset: true })),
  issueChange: jest.fn(async () => challenge),
  change: jest.fn(async () => ({ changed: true })),
  issueBinding: jest.fn(async () => challenge),
  bind: jest.fn(async () => ({ bound: true })),
  issueRebindOld: jest.fn(async () => challenge),
  issueRebindNew: jest.fn(async () => challenge),
  rebind: jest.fn(async () => ({ rebound: true })),
  receipt: jest.fn(async () => ({ changed: true })),
};

const writes = [
  ['registration/challenges', 'issueRegistration', registration, 202, challenge, false],
  ['registration/confirm', 'register', { ...registration, ...proof }, 201, { registered: true }, false],
  ['password-reset/challenges', 'issueReset', reset, 202, challenge, false],
  ['password-reset/confirm', 'reset', { ...reset, ...proof, ...update }, 200, { reset: true }, false],
  ['password-change/challenges', 'issueChange', password, 202, challenge, true],
  ['password-change/confirm', 'change', { ...password, ...proof, ...update }, 200, { changed: true }, true],
  ['binding/challenges', 'issueBinding', binding, 202, challenge, true],
  ['binding/confirm', 'bind', { ...binding, ...proof }, 200, { bound: true }, true],
  ['rebind/old-challenges', 'issueRebindOld', rebind, 202, challenge, true],
  ['rebind/new-challenges', 'issueRebindNew', { ...rebind, ...oldProof }, 202, challenge, true],
  ['rebind/confirm', 'rebind', { ...rebind, oldChallengeId, newChallengeId, newCode: '019001' }, 200, { rebound: true }, true],
] as const;

describe('手机号认证 HTTP 边界', () => {
  it.each(['CURRENT_PASSWORD_INVALID', 'PHONE_BINDING_REQUIRED', 'PHONE_BINDING_UNAVAILABLE'] as const)(
    '保留 %s 以便 App 安全恢复', async (problem) => {
      service.issueChange.mockRejectedValueOnce(new AuthProblem(problem));
      const response = await request(app.getHttpServer()).post('/auth/phone/password-change/challenges')
        .set('Authorization', 'Bearer ' + token).set('Idempotency-Key', key).send(password);
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe(problem);
    });
  let app: INestApplication;
  const config = { mode: 'disabled', phoneMode: 'test', activeKeyId: 'v1', keys: new Map() };
  const rates = { source: jest.fn(async (_ip: string): Promise<void> => {}) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [PhoneAuthController],
      providers: [
        { provide: PhoneAuthService, useValue: service },
        { provide: AUTH_CONFIG, useValue: config },
        { provide: AuthRateLimiter, useValue: rates },
        { provide: SessionService, useValue: { authenticate: jest.fn(async () => identity) } },
        RegistrationGuard,
        { provide: APP_GUARD, useClass: SessionGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    config.phoneMode = 'test';
    jest.clearAllMocks();
  });

  it.each(writes)('POST /%s 按契约校验并规范化请求', async (path, method, body, status, data, protectedRoute) => {
    const send = request(app.getHttpServer()).post('/auth/phone/' + path).set('Idempotency-Key', key);
    if (protectedRoute) send.set('Authorization', 'Bearer ' + token);
    const response = await send.send(body);
    expect(response.status).toBe(status);
    expect(response.body).toEqual({ data });
    expect(response.headers['cache-control']).toBe('no-store');
    const normalized = {
      ...body,
      ...('account' in body ? { account: 'student_7' } : {}),
      ...('phone' in body ? { phone: '+8613800138000' } : {}),
      ...('newPhone' in body ? { newPhone: '+8613800138000' } : {}),
    };
    expect(service[method]).toHaveBeenCalledWith(...(protectedRoute ? [identity] : []), expect.objectContaining(normalized),
      key, ...(method === 'issueReset' ? [false] : []));
    expect(rates.source).toHaveBeenCalledTimes(1);
  });

  it('新版找回调用可接收统一的账号手机号不匹配错误', async () => {
    service.issueReset.mockRejectedValueOnce(new AuthProblem('PHONE_RESET_MISMATCH'));
    const response = await request(app.getHttpServer()).post('/auth/phone/password-reset/challenges')
      .set('Idempotency-Key', key).set('X-Phone-Reset-Feedback', 'binding-v1').send(reset);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('PHONE_RESET_MISMATCH');
    expect(service.issueReset).toHaveBeenCalledWith({ account: 'student_7', phone: '+8613800138000' }, key, true);
    expect(rates.source).toHaveBeenCalledTimes(1);
  });

  it.each(writes.filter((row) => row[5]))('POST /%s 要求当前有效会话', async (path, method, body) => {
    const response = await request(app.getHttpServer()).post('/auth/phone/' + path).set('Idempotency-Key', key).send(body);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: expect.objectContaining({ code: 'AUTHENTICATION_FAILED' }) });
    expect(service[method]).not.toHaveBeenCalled();
  });

  it.each([
    { ...registration, ...proof, userId: 'other-user' },
    { ...registration, ...proof, code: 7 },
    { ...registration, ...proof, code: '０００００７' },
    { ...registration, ...proof, code: '000007\n' },
    { ...registration, ...proof, challengeId: 'A'.repeat(32) },
    { ...registration, ...proof, phone: '+12025550123' },
    { ...registration, ...proof, phone: '12800138000' },
    { ...registration, ...proof, phone: 13800138000 },
    { ...registration, ...proof, password: 'student_7123' },
    JSON.stringify({ ...registration, ...proof }).replace(/}$/, ',"__proto__": {"userId":"other-user"}}'),
  ])('拒绝无效注册确认且不调用服务', async (body) => {
    const response = await request(app.getHttpServer()).post('/auth/phone/registration/confirm')
      .set('Idempotency-Key', key).set('Content-Type', 'application/json').send(body);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(response.body)).not.toContain(registration.password);
    expect(service.register).not.toHaveBeenCalled();
  });

  it('换绑确认拒绝提交旧验证码及其他未知字段', async () => {
    const response = await request(app.getHttpServer()).post('/auth/phone/rebind/confirm')
      .set('Authorization', 'Bearer ' + token).set('Idempotency-Key', key)
      .send({ ...rebind, ...oldProof, newChallengeId, newCode: '019001' });
    expect(response.status).toBe(400);
    expect(response.body.error.details).toEqual([{ path: 'oldCode', constraints: ['whitelistValidation'] }]);
    expect(service.rebind).not.toHaveBeenCalled();
  });

  it('拒绝没有请求键的写入', async () => {
    const response = await request(app.getHttpServer()).post('/auth/phone/password-reset/challenges').send(reset);
    expect(response.status).toBe(400);
    expect(response.body.error.details).toEqual([{ path: 'Idempotency-Key', constraints: ['requestKeyFormat'] }]);
    expect(service.issueReset).not.toHaveBeenCalled();
  });

  it('停用时发码统一不可用，不访问来源预算', async () => {
    config.phoneMode = 'disabled';
    const response = await request(app.getHttpServer()).post('/auth/phone/password-reset/challenges')
      .set('Idempotency-Key', key).send(reset);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(rates.source).not.toHaveBeenCalled();
    expect(service.issueReset).not.toHaveBeenCalled();
  });

  it('停用时本人仍可查询既有回执', async () => {
    config.phoneMode = 'disabled';
    const response = await request(app.getHttpServer()).get('/auth/phone/operation-receipts/' + key)
      .set('Authorization', 'Bearer ' + token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { changed: true } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(service.receipt).toHaveBeenCalledWith(identity, key);
    expect(rates.source).toHaveBeenCalledTimes(1);
  });

  it('没有当前会话不能查询回执', async () => {
    const response = await request(app.getHttpServer()).get('/auth/phone/operation-receipts/' + key);
    expect(response.status).toBe(401);
    expect(service.receipt).not.toHaveBeenCalled();
  });
});
