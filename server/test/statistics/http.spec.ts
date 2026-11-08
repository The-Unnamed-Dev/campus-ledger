import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { ServiceUnavailableException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { parseStatisticsQuery } from '../../src/ledger/ledger-statistics.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

describe('周期统计 HTTP 合约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const sessions = { authenticate: jest.fn(async () => identity), authorizeWrite: jest.fn(async () => {}) };
  type Row = { bucket: string; incomeMinor: string; expenseMinor: string };
  const tx = { $queryRaw: jest.fn<() => Promise<Row[]>>() };
  const prisma = { $transaction: async (work: (client: typeof tx) => unknown) => work(tx) };
  const zero = { income: '0.00', expense: '0.00', balance: '0.00' };
  const leapMonth = 'period=month&year=2024&month=02';

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue(prisma).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });

  afterAll(async () => app?.close());
  beforeEach(() => {
    jest.clearAllMocks();
    tx.$queryRaw.mockResolvedValue([]);
  });

  const get = (query: string) => request(app.getHttpServer()).get(`/statistics/overview?${query}`).set('Authorization', `Bearer ${token}`);

  it('空闰月返回完整 29 个有序零节点，使用可信会话与统一包装', async () => {
    const response = await get(leapMonth).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data).toEqual({
      period: 'month', year: 2024, month: 2, granularity: 'day',
      start: '2024-02-01', endInclusive: '2024-02-29', totals: zero,
      trend: Array.from({ length: 29 }, (_, i) => ({ bucket: `2024-02-${String(i + 1).padStart(2, '0')}`, ...zero })),
    });
    expect(sessions.authorizeWrite).toHaveBeenCalledWith(tx, identity);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('9999 年有 12 个节点，合计取自同一次分桶并保留超安全整数的分位', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { bucket: '9999-12', incomeMinor: '0', expenseMinor: '9007199254740993' },
      { bucket: '9999-01', incomeMinor: '1', expenseMinor: '0' },
    ]);
    const response = await get('period=year&year=9999&granularity=month').expect(200);
    expect(response.body.data.start).toBe('9999-01-01');
    expect(response.body.data.endInclusive).toBe('9999-12-31');
    expect(response.body.data.trend).toHaveLength(12);
    expect(response.body.data.trend[0]).toEqual({ bucket: '9999-01', income: '0.01', expense: '0.00', balance: '0.01' });
    expect(response.body.data.trend[1]).toEqual({ bucket: '9999-02', ...zero });
    expect(response.body.data.totals).toEqual({ income: '0.01', expense: '90071992547409.93', balance: '-90071992547409.92' });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('省略日期时按上海时间跨年，普通世纪年二月不补闰日', async () => {
    const atShanghaiNewYear = new Date('2026-12-31T16:00:00Z');
    expect(parseStatisticsQuery('/statistics/overview?period=month', atShanghaiNewYear))
      .toMatchObject({ year: 2027, month: 1, start: '2027-01-01', endInclusive: '2027-01-31' });
    expect(parseStatisticsQuery('/statistics/overview?period=year', atShanghaiNewYear))
      .toMatchObject({ year: 2027, start: '2027-01-01', endInclusive: '2027-12-31' });
    const century = (await get('period=month&year=1900&month=2').expect(200)).body.data;
    expect(century.endInclusive).toBe('1900-02-28');
    expect(century.trend).toHaveLength(28);
  });

  it.each([
    '', 'period=week', 'period=year&year=0999', 'period=year&year=10000',
    'period=year&year=2024%0A', 'period=year&year=2024&month=2', 'period=month&year=2024',
    'period=month&month=2', 'period=month&year=2024&month=13',
    'period=year&granularity=day', 'period=month&granularity=month', 'period=year&granularity=',
    'period=year&year=2024&y%65ar=2025', 'period=year&ownerId=victim', 'period=year&__proto__=victim',
  ])('拒绝非法或含歧义的原始查询 %s', async (query) => {
    expect((await get(query).expect(400)).body.error.code).toBe('INVALID_REQUEST');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('拒绝请求体及无会话调用，事务内授权失败时不执行聚合', async () => {
    await get(leapMonth).send({ userId: 'victim' }).expect(400);
    await request(app.getHttpServer()).get(`/statistics/overview?${leapMonth}`).expect(401);
    sessions.authorizeWrite.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    expect((await get(leapMonth).expect(401)).body.error.code).toBe('AUTHENTICATION_FAILED');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('SQL 失败与无效分桶返回 503，无伪造零额，下一次查询可以恢复', async () => {
    tx.$queryRaw.mockRejectedValueOnce(new ServiceUnavailableException());
    expect((await get(leapMonth).expect(503)).body).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    tx.$queryRaw.mockResolvedValueOnce([{ bucket: '2024-03-01', incomeMinor: '0', expenseMinor: '1' }]);
    expect((await get(leapMonth).expect(503)).body.data).toBeUndefined();
    await get(leapMonth).expect(200);
  });
});
