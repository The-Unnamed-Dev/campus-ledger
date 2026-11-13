import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import type { CalendarRow } from '../../src/ledger/ledger-calendar.js';

describe('月历 API 的完整 HTTP 接线', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url'), identity = { userId: 'trusted-owner', sessionId: 'session' };
  const sessions = { authenticate: jest.fn(async () => identity), authorizeRead: jest.fn(async () => {}), authorizeWrite: jest.fn(async () => {}) };
  const raw = jest.fn<(sql: Prisma.Sql) => Promise<CalendarRow[]>>();
  const tx = { $queryRaw: raw };
  const transaction = jest.fn(async <T>(work: (value: typeof tx) => Promise<T>, _options: unknown) => work(tx));
  const get = (query = '') => request(app.getHttpServer()).get('/ledger/calendar' + query).set('Authorization', `Bearer ${token}`);
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue({ $transaction: transaction }).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => { jest.clearAllMocks(); raw.mockReset(); raw.mockResolvedValue([]); });
  it('只有一次受保护、有界 SQL 聚合，使用只读授权，返回完整月与 no-store', async () => {
    raw.mockResolvedValueOnce([{ date: '2026-12-05', incomeMinor: '0', expenseMinor: '2030' }]);
    const response = await get('?month=2026-12&from=2026-12-05&to=2027-01-02&direction=expense').expect(200);
    expect(response.headers['cache-control']).toBe('no-store'); expect(response.body.data.days).toHaveLength(31);
    expect(response.body.data.totals).toEqual({ income: '0.00', expense: '20.30', balance: '-20.30' });
    expect(sessions.authorizeRead).toHaveBeenCalledWith(tx, identity); expect(sessions.authorizeWrite).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    expect(raw).toHaveBeenCalledTimes(1);
    const sql = raw.mock.calls[0]![0];
    expect(sql.text).toContain('GROUP BY occurred_on'); expect(sql.text).toContain('MAX_EXECUTION_TIME(4000)');
    expect(sql.values).toEqual([identity.userId, '2026-12-01', '2027-01-01', '2026-12-05', '2027-01-02', 'expense']);
    expect(sql.text).not.toContain(identity.userId);
  });
  it('最高月份不用 10000 年边界，空月补零', async () => {
    const data = (await get('?month=9999-12').expect(200)).body.data;
    expect(data.days.at(-1)).toEqual({ date: '9999-12-31', inRange: true, income: '0.00', expense: '0.00', balance: '0.00' });
    expect(raw.mock.calls[0]![0].values).toEqual([identity.userId, '9999-12-01', '9999-12-31']);
    expect(raw.mock.calls[0]![0].text).toContain('occurred_on <=');
  });
  it.each(['?userId=victim', '?month=2026-12&month=2026-12', '?month=', '?from=', '?unknown=x', '?month[]=2026-12'])(
    '非法查询 %s 在 SQL 前拒绝', async (query) => { await get(query).expect(400); expect(raw).not.toHaveBeenCalled(); });
  it('非法日期和方向保留既有机器码，GET 任意非空请求体均拒绝', async () => {
    expect((await get('?month=2026-13').expect(400)).body.error.code).toBe('INVALID_BUSINESS_DATE');
    expect((await get('?direction=all').expect(400)).body.error.code).toBe('INVALID_DIRECTION');
    await get().send({ userId: 'victim' }).expect(400); await get().send({}).expect(400);
    await get().set('Content-Type', 'text/plain').send('x').expect(400);
    expect(raw).not.toHaveBeenCalled();
  });
  it('未认证或撤销返回 401；SQL 失败连无交集范围也返回 503，而不是成功零额', async () => {
    await request(app.getHttpServer()).get('/ledger/calendar').expect(401);
    sessions.authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await get().expect(401); expect(raw).not.toHaveBeenCalled();
    raw.mockRejectedValueOnce(new Error('PRIVATE_SQL_FIXTURE'));
    const response = await get('?month=2026-12&from=2027-01-01').expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE'); expect(response.body.data).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE_SQL_FIXTURE');
  });
  it('事务内授权失效或异常聚合不会返回成功', async () => {
    sessions.authorizeRead.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await get('?month=2026-12').expect(401); expect(raw).not.toHaveBeenCalled();
    raw.mockResolvedValueOnce([{ date: '2027-01-01', incomeMinor: '1', expenseMinor: '0' }]);
    await get('?month=2026-12').expect(503);
  });
});
