import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap.js';
import { AUTH_CONFIG } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { SessionService } from '../../src/auth/session.service.js';

describe('登录及受保护接口 HTTP 契约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const rates = { source: jest.fn(async () => {}) };
  const meProfile = { userId: 'user-id', account: 'student_7', nickname: null };
  const sessions = {
    login: jest.fn<SessionService['login']>().mockResolvedValue({ token, expiresAt: '2026-11-09T00:00:00.000Z' }),
    authenticate: jest.fn<SessionService['authenticate']>().mockResolvedValue({ userId: 'user-id', sessionId: 'session-id' }),
    logout: jest.fn<SessionService['logout']>().mockResolvedValue({ loggedOut: true }),
    me: jest.fn<SessionService['me']>().mockResolvedValue(meProfile),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map() })
      .overrideProvider(AuthRateLimiter).useValue(rates).overrideProvider(SessionService).useValue(sessions).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('禁用投递时仍可登录，账号规范化且返回 no-store', async () => {
    const response = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', 'k'.repeat(32))
      .send({ account: ' Student_7 ', password: 'password value' });
    expect(response.status).toBe(200); expect(response.body.data.token).toBe(token);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(sessions.login).toHaveBeenCalledWith('student_7', 'password value', 'k'.repeat(32));
    expect(rates.source).toHaveBeenCalledTimes(1);
  });
  it('缺失或无效凭据统一 401，保护接口不返回用户数据', async () => {
    const response = await request(app.getHttpServer()).get('/auth/me');
    expect(response.status).toBe(401); expect(response.body.error.code).toBe('AUTHENTICATION_FAILED');
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(sessions.authenticate).not.toHaveBeenCalled();
    const malformed = await request(app.getHttpServer()).get('/auth/me').set('Authorization', 'Bearer short');
    expect(malformed.status).toBe(401); expect(malformed.body).toEqual(response.body);
    expect(malformed.headers['www-authenticate']).toBe('Bearer');
    expect(sessions.authenticate).not.toHaveBeenCalled();
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    const revoked = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
    expect(revoked.status).toBe(401); expect(revoked.body.error.code).toBe('AUTHENTICATION_FAILED');
    expect(revoked.headers['www-authenticate']).toBe('Bearer');
    expect(revoked.headers['cache-control']).toBe('no-store');
  });
  it.each(['Bearer ', 'bearer ', 'BEARER ', 'bEaReR   '])('保护接口和登出接受合法认证头且不改变令牌：%s', async (prefix) => {
    const me = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `${prefix}${token}`);
    expect(me.status).toBe(200); expect(me.body).toEqual({ data: meProfile });
    expect(sessions.authenticate).toHaveBeenCalledWith(token);
    expect(sessions.me).toHaveBeenCalledWith({ userId: 'user-id', sessionId: 'session-id' });
    expect(me.headers['www-authenticate']).toBeUndefined();
    const out = await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `${prefix}${token}`);
    expect(out.status).toBe(200); expect(out.body).toEqual({ data: { loggedOut: true } });
    expect(sessions.logout).toHaveBeenCalledWith(token);
    expect(out.headers['www-authenticate']).toBeUndefined();
  });
  it('登出缺失或无效凭据也返回认证挑战，不执行撤销', async () => {
    const missing = await request(app.getHttpServer()).post('/auth/logout');
    const malformed = await request(app.getHttpServer()).post('/auth/logout').set('Authorization', 'Bearer short');
    for (const response of [missing, malformed]) {
      expect(response.status).toBe(401); expect(response.body.error.code).toBe('AUTHENTICATION_FAILED');
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(sessions.logout).not.toHaveBeenCalled();
  });
  it('鉴权存储故障返回 503，成功只使用服务端身份', async () => {
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('SERVICE_UNAVAILABLE'));
    const failed = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
    expect(failed.status).toBe(503); expect(failed.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(failed.headers['www-authenticate']).toBeUndefined();
    const ok = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
    expect(ok.body).toEqual({ data: meProfile });
  });
  it('重复登出不经过会话有效性检查', async () => {
    for (let i = 0; i < 2; i++) {
      const result = await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${token}`);
      expect(result.status).toBe(200); expect(result.body).toEqual({ data: { loggedOut: true } });
    }
    expect(sessions.authenticate).not.toHaveBeenCalled();
  });
  it('健康探针不受鉴权影响', async () => {
    const result = await request(app.getHttpServer()).get('/healthz');
    expect(result.status).toBe(200); expect(sessions.authenticate).not.toHaveBeenCalled();
  });
});
