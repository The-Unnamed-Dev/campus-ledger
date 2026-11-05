import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/bootstrap.js';
import { AUTH_CONFIG } from '../../src/auth/auth-config.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { AuthRateLimiter } from '../../src/auth/auth-rate-limiter.js';
import { RegistrationService } from '../../src/auth/registration.service.js';
import { TestInbox, DisabledDelivery, deliverWithinBudget } from '../../src/auth/delivery.js';
import { redactSensitive } from '../../src/common/logging/redact.js';

describe('受控投递与秘密生命周期', () => {
  afterEach(() => jest.useRealTimers());
  const message = { challengeId: 'a'.repeat(32), contactType: 'email' as const, contact: 'a@example.com', code: '001234' };
  it('接收端只允许同进程读取一次，销毁和过期都清除授权材料', async () => {
    jest.useFakeTimers();
    const inbox = new TestInbox();
    await deliverWithinBudget(inbox, message);
    expect(inbox.take(message.challengeId)).toEqual(message);
    expect(inbox.take(message.challengeId)).toBeUndefined();
    await inbox.deliver(message, new AbortController().signal);
    await jest.advanceTimersByTimeAsync(300000);
    expect(inbox.take(message.challengeId)).toBeUndefined();
    await inbox.deliver(message, new AbortController().signal);
    inbox.onModuleDestroy(); expect(inbox.take(message.challengeId)).toBeUndefined();
  });

  it('重置链接的测试接收期限与十五分钟授权一致', async () => {
    jest.useFakeTimers();
    const inbox = new TestInbox();
    const reset = { ...message, code: '', resetLink: 'https://example.test/reset#challenge=example&secret=example' };
    await inbox.deliver(reset, new AbortController().signal);
    await jest.advanceTimersByTimeAsync(300001);
    expect(inbox.take(reset.challengeId)).toEqual(reset);
    await inbox.deliver(reset, new AbortController().signal);
    await jest.advanceTimersByTimeAsync(900000);
    expect(inbox.take(reset.challengeId)).toBeUndefined();
  });
  it('容量有上限，过期条目可回收，已取消的投递拒绝', async () => {
    jest.useFakeTimers();
    const inbox = new TestInbox(), controller = new AbortController();
    for (let i = 0; i < 1024; i++) await inbox.deliver({ ...message, challengeId: String(i) }, controller.signal);
    await expect(inbox.deliver(message, controller.signal)).rejects.toBeInstanceOf(AuthProblem);
    await jest.advanceTimersByTimeAsync(300001);
    await expect(inbox.deliver(message, controller.signal)).resolves.toBeUndefined();
    controller.abort();
    await expect(inbox.deliver(message, controller.signal)).rejects.toBeInstanceOf(AuthProblem);
  });
  it('禁用、失败及超过五秒投递只产生安全的不可用错误', async () => {
    await expect(new DisabledDelivery().deliver()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(deliverWithinBudget({ deliver: async () => { throw new Error('private-provider-error'); } }, message))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    jest.useFakeTimers(); let signal: AbortSignal | undefined;
    const result = deliverWithinBudget({ deliver: (_message, value) => { signal = value; return new Promise(() => {}); } }, message).catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(5001);
    expect(await result).toMatchObject({ code: 'SERVICE_UNAVAILABLE' }); expect(signal?.aborted).toBe(true);
  });
});

describe('真实 Nest 注册接口与统一异常出口', () => {
  let app: INestApplication;
  const config = { mode: 'test', activeKeyId: 'unused', keys: new Map() };
  const rates = { source: jest.fn(async (_ip: string): Promise<void> => {}) };
  const service = {
    issue: jest.fn(async () => ({ challengeId: 'a'.repeat(32), expiresAt: '2026-11-02T00:00:00.000Z', retryAfterSeconds: 60 })),
    register: jest.fn(async () => ({ registered: true })),
  };
  const form = { account: 'student_7', password: 'Z7!kP2', contactType: 'email', contact: 'a@example.com' };
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config).overrideProvider(AuthRateLimiter).useValue(rates)
      .overrideProvider(RegistrationService).useValue(service).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => { jest.clearAllMocks(); config.mode = 'test'; });
  const post = (path: string, body: object) => request(app.getHttpServer()).post(`/auth/${path}`)
    .set('Idempotency-Key', 'a'.repeat(32)).send(body);
  it('成功包装、状态码及 no-store 统一生效', async () => {
    const response = await post('registration-challenges', form);
    expect(response.status).toBe(202); expect(response.body.data.challengeId).toHaveLength(32);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(rates.source).toHaveBeenCalledTimes(1);
    const registered = await post('register', { ...form, challengeId: 'a'.repeat(32), code: '001234' });
    expect(registered.status).toBe(201); expect(registered.body).toEqual({ data: { registered: true } });
  });
  it('未知越权字段、无效请求标识和类型错误由实际运行时管道拒绝', async () => {
    const response = await post('registration-challenges', { ...form, role: 'admin', password: 42 });
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(service.issue).not.toHaveBeenCalled();
    const noKey = await request(app.getHttpServer()).post('/auth/registration-challenges').send(form);
    expect(noKey.status).toBe(400); expect(JSON.stringify(noKey.body)).not.toContain(form.password);
  });
  it('畸形 JSON 也先检查来源，且不回显解析失败时的密码片段', async () => {
    const response = await request(app.getHttpServer()).post('/auth/register').set('Content-Type', 'application/json')
      .send('{"password":"private-json-marker",');
    expect(response.status).toBe(400); expect(response.headers['cache-control']).toBe('no-store');
    expect(rates.source).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain('private-json-marker');
  });
  it.each(['prototype', ...Object.getOwnPropertyNames(Object.prototype)])('保留键 %s 被明确拒绝，不能被转换器静默丢弃', async (name) => {
    const response = await post('registration-challenges', { ...form, [name]: { role: 'admin' } });
    expect(response.status).toBe(400); expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(service.issue).not.toHaveBeenCalled(); expect(rates.source).toHaveBeenCalledTimes(1);
  });
  it('限流与处理中错误码保留语义，并提供有界 Retry-After', async () => {
    rates.source.mockRejectedValueOnce(new AuthProblem('RATE_LIMITED', 60));
    const limited = await post('registration-challenges', form);
    expect(limited.status).toBe(429); expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBe('60');
    service.issue.mockRejectedValueOnce(new AuthProblem('REQUEST_IN_PROGRESS', 1));
    const pending = await post('registration-challenges', form);
    expect(pending.status).toBe(409); expect(pending.headers['retry-after']).toBe('1');
  });
  it('禁用投递不调用限流存储，不影响存活，未知取码 API 不存在', async () => {
    config.mode = 'disabled';
    const disabled = await post('registration-challenges', form);
    expect(disabled.status).toBe(503); expect(disabled.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(rates.source).not.toHaveBeenCalled();
    expect((await request(app.getHttpServer()).get('/healthz')).status).toBe(200);
    expect((await request(app.getHttpServer()).get('/auth/test/code')).status).toBe(404);
  });
});

describe('新增认证秘密脱敏', () => {
  it('完整擦除密码派生记录和多版本 HMAC 配置对象', () => {
    const output = redactSensitive('password_hash=derived-marker secretDigest=digest-marker AUTH_HMAC_KEYS={"v1":"key-one-marker",\n"v2":"key-two-marker"} code=P2010');
    for (const value of ['derived-marker', 'digest-marker', 'key-one-marker', 'key-two-marker']) expect(output).not.toContain(value);
    expect(output).toContain('code=P2010');
  });
  it('擦除验证码、国际手机号、联系字段和原始重置深链，保留安全诊断码', () => {
    const input = 'code=001234 phone=13800138000 +442079460123 contact=a@example.com https://example.com/reset#token=private-reset-value code=P2010';
    const output = redactSensitive(input);
    for (const value of ['001234', '13800138000', '+442079460123', 'a@example.com', 'private-reset-value']) expect(output).not.toContain(value);
    expect(output).toContain('code=P2010');
  });
});
