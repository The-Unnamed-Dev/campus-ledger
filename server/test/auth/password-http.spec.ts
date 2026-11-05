import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap.js';
import { AUTH_CONFIG } from '../../src/auth/auth-config.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { PasswordResetService, RESET_LINK, resetLinkConfig } from '../../src/auth/password-reset.service.js';
import { PasswordChangeService } from '../../src/auth/password-change.service.js';
import { SessionService } from '../../src/auth/session.service.js';

describe('密码 API HTTP 边界', () => {
  let app: INestApplication;
  const rates = { source: jest.fn(async (_ip: string): Promise<void> => {}) };
  const resets = {
    issue: jest.fn(async () => ({ accepted: true })),
    reset: jest.fn(async () => ({ reset: true })),
  };
  const changes = { change: jest.fn(async () => ({ changed: true })), receipt: jest.fn(async () => ({ changed: true })) };
  const sessions = { authenticate: jest.fn(async () => ({ userId: 'a'.repeat(32), sessionId: 'b'.repeat(32) })) };
  const key = 'K'.repeat(32), token = Buffer.alloc(32, 1).toString('base64url');
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue({ mode: 'test', activeKeyId: 'v1', keys: new Map() })
      .overrideProvider(RESET_LINK).useValue('https://example.test/reset')
      .overrideProvider(AuthRateLimiter).useValue(rates)
      .overrideProvider(PasswordResetService).useValue(resets)
      .overrideProvider(PasswordChangeService).useValue(changes)
      .overrideProvider(SessionService).useValue(sessions).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  it('申请只返回统一受理结果并规范化账号', async () => {
    const response = await request(app.getHttpServer()).post('/auth/password-reset-requests')
      .set('Idempotency-Key', key).send({ account: ' Student_7 ', contactType: 'email', contact: 'u@example.com' });
    expect(response.status).toBe(202); expect(response.body).toEqual({ data: { accepted: true } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(resets.issue).toHaveBeenCalledWith(expect.objectContaining({ account: 'student_7' }), key);
    expect(rates.source).toHaveBeenCalledTimes(1);
  });
  it('拒绝无效或额外字段，不回显秘密', async () => {
    const response = await request(app.getHttpServer()).post('/auth/password-resets')
      .set('Idempotency-Key', key).send({ challengeId: 'a'.repeat(32), secret: 's'.repeat(43),
        password: 'valid secret password', userId: 'other-user' });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).not.toContain('valid secret password');
    expect(resets.reset).not.toHaveBeenCalled();
  });
  it('改密只能使用认证用户，不接受客户端 userId', async () => {
    const response = await request(app.getHttpServer()).post('/auth/password/change')
      .set('Authorization', 'Bearer ' + token).set('Idempotency-Key', key)
      .send({ oldPassword: 'old password', newPassword: 'new secure password', userId: 'other-user' });
    expect(response.status).toBe(400); expect(changes.change).not.toHaveBeenCalled();
  });
  it('回执查询要求当前有效会话并执行来源限流', async () => {
    const response = await request(app.getHttpServer()).get('/auth/password/change-receipts/' + key)
      .set('Authorization', 'Bearer ' + token);
    expect(response.status).toBe(200); expect(response.body).toEqual({ data: { changed: true } });
    expect(sessions.authenticate).toHaveBeenCalledTimes(1); expect(rates.source).toHaveBeenCalledTimes(1);
  });
});

describe('重置链接就绪配置', () => {
  const priorReady = process.env['AUTH_RESET_LINK_READY'], priorUrl = process.env['AUTH_RESET_LINK_URL'];
  afterEach(() => {
    if (priorReady === undefined) delete process.env['AUTH_RESET_LINK_READY']; else process.env['AUTH_RESET_LINK_READY'] = priorReady;
    if (priorUrl === undefined) delete process.env['AUTH_RESET_LINK_URL']; else process.env['AUTH_RESET_LINK_URL'] = priorUrl;
  });
  it.each(['http://example.test/reset', 'https://user@example.test/reset', 'https://example.test/reset?x=1',
    'https://example.test/reset#secret', 'https://example.test/'])('拒绝不安全配置 %s', (url) => {
    process.env['AUTH_RESET_LINK_READY'] = 'true'; process.env['AUTH_RESET_LINK_URL'] = url;
    expect(resetLinkConfig()).toBeNull();
  });
  it('必须显式就绪并使用固定 HTTPS 路径', () => {
    process.env['AUTH_RESET_LINK_URL'] = 'https://example.test/reset';
    delete process.env['AUTH_RESET_LINK_READY']; expect(resetLinkConfig()).toBeNull();
    process.env['AUTH_RESET_LINK_READY'] = 'true'; expect(resetLinkConfig()).toBe('https://example.test/reset');
  });
});
