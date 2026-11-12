import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { ServiceUnavailableException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { parseCategoryShareQuery } from '../../src/ledger/category-share.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

describe('分类占比 HTTP 合约', () => {
  let app: INestApplication;
  const token = randomBytes(32).toString('base64url');
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const sessions = {
    authenticate: jest.fn(async () => identity),
    authorizeWrite: jest.fn(async () => {}),
    authorizeRead: jest.fn(async () => {}),
  };
  type Row = { categoryId: string | null; name: string | null; amountMinor: string };
  const tx = { $queryRaw: jest.fn<() => Promise<Row[]>>() };
  const prisma = { $transaction: async (work: (client: typeof tx) => unknown) => work(tx) };

  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const december = 'period=month&year=2026&month=12';
  const get = (query: string) => request(app.getHttpServer())
    .get(`/statistics/categories?${query}`).set('Authorization', `Bearer ${token}`);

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

  it('空周期返回零分母与空分类，使用只读授权且不取写锁', async () => {
    const response = await get(december).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data).toEqual({
      period: 'month', year: 2026, month: 12, start: '2026-12-01', endInclusive: '2026-12-31',
      direction: 'expense', total: '0.00', categories: [],
    });
    expect(sessions.authorizeRead).toHaveBeenCalledWith(tx, identity);
    expect(sessions.authorizeWrite).not.toHaveBeenCalled();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('分类与未分类混合：分母为两者之和，占比向下取整且总和可以小于一万', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { categoryId: idA, name: '餐饮', amountMinor: '8050' },
      { categoryId: null, name: null, amountMinor: '2550' },
    ]);
    const data = (await get(december).expect(200)).body.data;
    expect(data.total).toBe('106.00');
    expect(data.categories).toEqual([
      { categoryId: idA, name: '餐饮', amount: '80.50', shareBps: 7594 },
      { categoryId: null, name: null, amount: '25.50', shareBps: 2405 },
    ]);
    const sum = data.categories.reduce((value: number, item: { shareBps: number }) => value + item.shareBps, 0);
    expect(sum).toBe(9999);
  });

  it('同名分类不合并，按标识各自成行', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { categoryId: idB, name: '其他', amountMinor: '2000' },
      { categoryId: idA, name: '其他', amountMinor: '1000' },
    ]);
    const data = (await get(december).expect(200)).body.data;
    expect(data.categories).toHaveLength(2);
    expect(data.categories.map((item: { categoryId: string }) => item.categoryId)).toEqual([idB, idA]);
    expect(data.total).toBe('30.00');
  });

  it('金额相同时按分类标识升序，未分类排在最后', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { categoryId: null, name: null, amountMinor: '1000' },
      { categoryId: idB, name: '乙', amountMinor: '1000' },
      { categoryId: idA, name: '甲', amountMinor: '1000' },
    ]);
    const data = (await get(december).expect(200)).body.data;
    expect(data.categories.map((item: { categoryId: string | null }) => item.categoryId)).toEqual([idA, idB, null]);
    expect(data.categories.every((item: { shareBps: number }) => item.shareBps === 3333)).toBe(true);
  });

  it('切换收入时分子与分母都使用收入，响应回显方向', async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ categoryId: idA, name: '工资', amountMinor: '500000' }]);
    const data = (await get(`${december}&direction=income`).expect(200)).body.data;
    expect(data.direction).toBe('income');
    expect(data.total).toBe('5000.00');
    expect(data.categories).toEqual([{ categoryId: idA, name: '工资', amount: '5000.00', shareBps: 10000 }]);
  });

  it('年度周期不含 month 字段，省略 direction 时默认支出', async () => {
    const data = (await get('period=year&year=2026').expect(200)).body.data;
    expect(data).toEqual({
      period: 'year', year: 2026, start: '2026-01-01', endInclusive: '2026-12-31',
      direction: 'expense', total: '0.00', categories: [],
    });
    expect(data).not.toHaveProperty('month');
  });

  it('合计超过安全整数仍保留最后一分，占比按十进制精度计算', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { categoryId: idA, name: '大额', amountMinor: '9007199254740993' },
      { categoryId: idB, name: '毫厘', amountMinor: '1' },
    ]);
    const data = (await get(december).expect(200)).body.data;
    expect(data.total).toBe('90071992547409.94');
    expect(data.categories[0]).toEqual({ categoryId: idA, name: '大额', amount: '90071992547409.93', shareBps: 9999 });
    expect(data.categories[1]).toEqual({ categoryId: idB, name: '毫厘', amount: '0.01', shareBps: 0 });
  });

  it('省略日期时按上海时间取当前周期，世纪年二月不补闰日', async () => {
    const atShanghaiNewYear = new Date('2026-12-31T16:00:00Z');
    expect(parseCategoryShareQuery('/statistics/categories?period=month', atShanghaiNewYear))
      .toMatchObject({ year: 2027, month: 1, start: '2027-01-01', endInclusive: '2027-01-31', direction: 'expense' });
    expect(parseCategoryShareQuery('/statistics/categories?period=year', atShanghaiNewYear))
      .toMatchObject({ year: 2027, start: '2027-01-01', endInclusive: '2027-12-31', direction: 'expense' });
    const century = (await get('period=month&year=1900&month=2').expect(200)).body.data;
    expect(century.endInclusive).toBe('1900-02-28');
  });

  it.each([
    '', 'period=week', 'period=year&year=0999', 'period=year&year=10000',
    'period=year&month=2', 'period=month&year=2024', 'period=month&year=2024&month=13',
    'period=year&granularity=day', 'period=year&year=2024&direction=both',
    'period=year&year=2024&direction=', 'period=year&year=2024&direction=%20expense',
    'period=year&year=2024&direction=expense&direction=income',
    'period=year&year=2024&ownerId=victim', 'period=year&year=2024&categoryId=victim',
    'period=year&year=2025&y%65ar=2026',
  ])('拒绝非法或含歧义的原始查询 %s', async (query) => {
    expect((await get(query).expect(400)).body.error.code).toBe('INVALID_REQUEST');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('拒绝请求体与无会话调用，事务内只读授权失败时不执行聚合', async () => {
    await get(december).send({ userId: 'victim' }).expect(400);
    await request(app.getHttpServer()).get(`/statistics/categories?${december}`).expect(401);
    sessions.authorizeRead.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    expect((await get(december).expect(401)).body.error.code).toBe('AUTHENTICATION_FAILED');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('SQL 失败或聚合形态非预期返回 503，不伪造零分类，恢复后可重查', async () => {
    tx.$queryRaw.mockRejectedValueOnce(new ServiceUnavailableException());
    expect((await get(december).expect(503)).body).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    await get(december).expect(200);
  });

  it.each([
    ['重复分组', [
      { categoryId: idA, name: '餐饮', amountMinor: '100' },
      { categoryId: idA, name: '餐饮', amountMinor: '200' },
    ]],
    ['零金额分组', [{ categoryId: idA, name: '餐饮', amountMinor: '0' }]],
    ['负数合计', [{ categoryId: idA, name: '餐饮', amountMinor: '-100' }]],
    ['小数合计', [{ categoryId: idA, name: '餐饮', amountMinor: '10.5' }]],
    ['空串合计', [{ categoryId: idA, name: '餐饮', amountMinor: '' }]],
    ['前导零', [{ categoryId: idA, name: '餐饮', amountMinor: '0100' }]],
    ['非法分类标识', [{ categoryId: 'not-a-hex-id', name: '餐饮', amountMinor: '100' }]],
    ['有标识无名称', [{ categoryId: idA, name: null, amountMinor: '100' }]],
    ['未分类带名称', [{ categoryId: null, name: '餐饮', amountMinor: '100' }]],
  ])('聚合结果形态非预期（%s）按失败处理', async (_name, rows) => {
    tx.$queryRaw.mockResolvedValueOnce(rows);
    const response = await get(december).expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.body.data).toBeUndefined();
  });
});
