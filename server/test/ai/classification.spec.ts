import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { SessionService } from '../../src/auth/session.service.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { configureApp } from '../../src/bootstrap.js';
import { classificationKey, parseClassification } from '../../src/ai/ai-classification-input.js';
import { AiClassificationStore } from '../../src/ai/ai-classification.store.js';
import { AiClassificationWorker } from '../../src/ai/ai-classification.worker.js';
import type { AiClassificationService } from '../../src/ai/ai-classification.service.js';

const body = { startOn: '2024-02-29', endOn: '9999-12-31', consent: { accepted: true as const, noticeVersion: 'classification-v1' as const } };
describe('自动分类范围与一次性授权', () => {
  it('保留合法跨年、闰日及最高日期，UUID与32位键指向同一操作', () => {
    expect(parseClassification(body)).toEqual(body);
    expect(classificationKey('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe('aaaaaaaabbbbccccddddeeeeeeeeeeee');
    expect(classificationKey('aaaaaaaabbbbccccddddeeeeeeeeeeee')).toBe('aaaaaaaabbbbccccddddeeeeeeeeeeee');
  });
  it.each([null, [], {}, { ...body, userId: 'other' }, { ...body, startOn: '2026-02-29' },
    { ...body, startOn: '0999-12-31' }, { ...body, endOn: '10000-01-01' }, { ...body, endOn: '2024-02-28' },
    { ...body, startOn: '2024-02-29\n' }, { ...body, endOn: '9999-12-31\r' },
    { ...body, startOn: '2024-02-29T00:00:00Z' }, { ...body, consent: { accepted: false, noticeVersion: 'classification-v1' } },
    { ...body, consent: { accepted: true, noticeVersion: 'old' } }, { ...body, consent: { accepted: true, noticeVersion: 'classification-v1', userId: 'other' } },
  ])('拒绝非法日期、越权字段和未确认授权 %#', value => { expect(() => parseClassification(value)).toThrow('自动分类请求参数无效'); });
  it.each(['latest', '', 'A'.repeat(32), 'a'.repeat(31), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee', 'a'.repeat(32) + '\n'])('拒绝非法操作键 %s', key => {
    expect(() => classificationKey(key)).toThrow('自动分类请求参数无效');
  });
});

describe('自动分类接口认证、路由与统一出口', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url'), key = 'a'.repeat(32);
  const identity = { userId: 'b'.repeat(32), sessionId: 'c'.repeat(32) };
  const authenticate = jest.fn(async () => identity);
  const store = { accept: jest.fn(async () => ({ status: 'queued' })), get: jest.fn(async () => ({ status: 'completed' })),
    latest: jest.fn(async (): Promise<object | null> => null), cancel: jest.fn(async () => ({ status: 'cancelled' })) };
  const call = (method: 'get' | 'put' | 'post', path: string) => request(app.getHttpServer())[method](`/ai/classification-jobs/${path}`).set('Authorization', `Bearer ${token}`);
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(SessionService).useValue({ authenticate })
      .overrideProvider(AiClassificationStore).useValue(store).overrideProvider(AiClassificationWorker).useValue({}).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  it('latest走静态路由，没有任务为null且不缓存', async () => {
    const result = await call('get', 'latest').expect(200);
    expect(result.body.data).toBeNull(); expect(result.headers['cache-control']).toBe('no-store');
    expect(store.latest).toHaveBeenCalledWith(identity); expect(store.get).not.toHaveBeenCalled();
  });
  it('受理返回202，查询和幂等取消返回200，始终传递可信身份', async () => {
    await call('put', key).send(body).expect(202);
    expect(store.accept).toHaveBeenCalledWith(identity, key, body);
    await call('get', key).expect(200); expect(store.get).toHaveBeenCalledWith(identity, key);
    await call('post', `${key}/cancel`).send({}).expect(200); expect(store.cancel).toHaveBeenCalledWith(identity, key);
  });
  it('已终结的发起重放返回200', async () => {
    store.accept.mockResolvedValueOnce({ status: 'completed' }); await call('put', key).send(body).expect(200);
  });
  it.each(['text/plain', 'application/octet-stream', 'application/x-www-form-urlencoded'])('未解析或非JSON取消请求体不能取消任务：%s', async contentType => {
    await call('post', `${key}/cancel`).set('Content-Type', contentType).send(contentType === 'application/x-www-form-urlencoded' ? '=' : '{}').expect(400);
    expect(store.cancel).not.toHaveBeenCalled();
  });
  it('GET请求体使用统一INVALID_REQUEST错误码，合法空请求体可取消', async () => {
    const response = await call('get', key).send({}).expect(400);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    await call('post', `${key}/cancel`).expect(200);
    expect(store.cancel).toHaveBeenCalledWith(identity, key);
  });
  it('拒绝查询参数、GET请求体和取消的未知字段', async () => {
    await call('get', `${key}?userId=other`).expect(400); await call('get', 'latest?x=1').expect(400);
    await call('put', `${key}?x=1`).send(body).expect(400); await call('get', key).send({}).expect(400);
    await call('post', `${key}/cancel`).send({ userId: 'other' }).expect(400);
    expect(store.accept).not.toHaveBeenCalled(); expect(store.get).not.toHaveBeenCalled(); expect(store.cancel).not.toHaveBeenCalled();
  });
  it('未登录和被撤销会话在业务之前拒绝', async () => {
    await request(app.getHttpServer()).get(`/ai/classification-jobs/${key}`).expect(401);
    authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED')); await call('get', key).expect(401);
    expect(store.get).not.toHaveBeenCalled();
  });
});

describe('无需客户端查询的任务恢复调度', () => {
  afterEach(() => jest.useRealTimers());
  it('扫描失败后继续下一轮，关闭后停止调度', async () => {
    jest.useFakeTimers();
    const recover = jest.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('fixture failure')).mockResolvedValue(undefined);
    const executor = { sweep: jest.fn(async () => {}), shutdown: jest.fn(async () => {}) };
    const worker = new AiClassificationWorker({ recover } as unknown as AiClassificationStore, executor as unknown as AiClassificationService);
    try {
      worker.onModuleInit();
      await jest.advanceTimersByTimeAsync(1000); expect(recover).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1000); expect(recover).toHaveBeenCalledTimes(2);
      expect(executor.sweep).toHaveBeenCalledTimes(1);
      await worker.onModuleDestroy(); await jest.advanceTimersByTimeAsync(20000);
      expect(recover).toHaveBeenCalledTimes(2);
    } finally { await worker.onModuleDestroy(); }
  });
  it('不重叠执行，关闭时等待当前恢复事务完成', async () => {
    jest.useFakeTimers();
    let finish!: () => void;
    const recover = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const worker = new AiClassificationWorker({ recover } as unknown as AiClassificationStore,
      { sweep: async () => {}, shutdown: async () => {} } as unknown as AiClassificationService);
    worker.onModuleInit(); await jest.advanceTimersByTimeAsync(1000);
    let closed = false; const shutdown = worker.onModuleDestroy().then(() => { closed = true; });
    await jest.advanceTimersByTimeAsync(30000); expect(closed).toBe(false); expect(recover).toHaveBeenCalledTimes(1);
    finish(); await shutdown; expect(closed).toBe(true);
    await jest.advanceTimersByTimeAsync(30000); expect(recover).toHaveBeenCalledTimes(1);
  });
});
