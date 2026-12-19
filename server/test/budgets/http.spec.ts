import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';

describe('预算 HTTP 契约', () => {
  let app: INestApplication;
  const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
  const token = randomBytes(32).toString('base64url');
  // findUnique 沿用原有同步 stub（Prisma 调用侧会 await 返回值）；其余异步替身返回 Promise<unknown>。
  type AsyncMock = (...args: unknown[]) => Promise<unknown>;
  const tx = {
    budget: {
      findUnique: jest.fn(), deleteMany: jest.fn<AsyncMock>(),
      create: jest.fn<AsyncMock>(), updateMany: jest.fn<AsyncMock>(),
    },
    budgetOperation: {
      findUnique: jest.fn<AsyncMock>(), findFirst: jest.fn<AsyncMock>(),
      aggregate: jest.fn<AsyncMock>(), create: jest.fn<AsyncMock>(),
    },
    $queryRaw: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  };
  const createdData = (index = 0): { data: Record<string, unknown> } =>
    (tx.budgetOperation.create.mock.calls[index] as unknown[])[0] as { data: Record<string, unknown> };
  const sessions = {
    authenticate: jest.fn(async () => identity),
    authorizeWrite: jest.fn(async () => {}),
    authorizeRead: jest.fn(async () => {}),
  };
  const prisma = { $transaction: async (work: (client: typeof tx) => unknown) => work(tx) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(BudgetReadPrismaService).useValue(prisma).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });

  afterAll(async () => app?.close());
  beforeEach(() => {
    jest.clearAllMocks();
    tx.budgetOperation.findUnique.mockResolvedValue(null);
    tx.budgetOperation.findFirst.mockResolvedValue(null);
    tx.budgetOperation.aggregate.mockResolvedValue({ _max: { version: null } });
    tx.budgetOperation.create.mockImplementation(async (input: unknown) =>
      (input as { data: Record<string, unknown> }).data);
    tx.budget.deleteMany.mockResolvedValue({ count: 1 });
    tx.budget.create.mockImplementation(async (input: unknown) => (input as { data: Record<string, unknown> }).data);
    tx.budget.updateMany.mockResolvedValue({ count: 1 });
    // 默认（不带 x-budget-include-planned）只聚合有效支出，不查计划表。
    tx.$queryRaw.mockImplementation(async (query: unknown) => {
      const text = typeof query === 'string' ? query : String((query as { sql?: string } | null)?.sql ?? '');
      return text.includes('planned_expenses') ? [{ plannedMinor: '0' }] : [{ spentMinor: '0' }];
    });
  });

  const get = (query: string) => request(app.getHttpServer()).get(`/budgets?${query}`).set('Authorization', `Bearer ${token}`);
  const getWithPlanned = (query: string, value = 'true') => request(app.getHttpServer())
    .get(`/budgets?${query}`).set('Authorization', `Bearer ${token}`)
    .set('x-budget-include-planned', value);
  const put = (path = '/budgets') => request(app.getHttpServer()).put(path).set('Authorization', `Bearer ${token}`);
  const start = '2026-12-28';
  const body = { period: 'week', start, amount: '0', expectedVersion: 0 };

  it('以可信会话读取跨年周期，未设置返回 null 和 no-store', async () => {
    tx.budget.findUnique.mockReturnValueOnce(null);
    const response = await get(`period=week&start=${start}`).expect(200);
    expect(response.body).toEqual({
      data: {
        period: 'week', start, end: '2027-01-04', budget: null,
        progress: { spent: '0.00', remaining: null, ratioBps: null, overBudget: false },
      },
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(sessions.authorizeRead).toHaveBeenCalledWith(tx, identity);
    expect(sessions.authorizeWrite).not.toHaveBeenCalled();
    expect(tx.budget.findUnique).toHaveBeenCalledWith({ where: { userId_period_startOn: {
      userId: identity.userId, period: 'week', startOn: new Date('2026-12-28T00:00:00Z'),
    } } });
    // 支出必须由数据库聚合，且限定本人、支出方向与本周期半开区间。
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: '未用满', amountMinor: 150_000n, spentMinor: 42_050n, amount: '1500.00',
      progress: { spent: '420.50', remaining: '1079.50', ratioBps: 2803, overBudget: false } },
    { name: '正好用满', amountMinor: 150_000n, spentMinor: 150_000n, amount: '1500.00',
      progress: { spent: '1500.00', remaining: '0.00', ratioBps: 10000, overBudget: false } },
    { name: '超预算', amountMinor: 10_000n, spentMinor: 15_000n, amount: '100.00',
      progress: { spent: '150.00', remaining: '-50.00', ratioBps: 15000, overBudget: true } },
    { name: '零预算有支出', amountMinor: 0n, spentMinor: 1n, amount: '0.00',
      progress: { spent: '0.01', remaining: '-0.01', ratioBps: null, overBudget: true } },
    { name: '零预算无支出', amountMinor: 0n, spentMinor: 0n, amount: '0.00',
      progress: { spent: '0.00', remaining: '0.00', ratioBps: null, overBudget: false } },
    { name: '上限金额', amountMinor: 999_999_999_999n, spentMinor: 999_999_999_999n, amount: '9999999999.99',
      progress: { spent: '9999999999.99', remaining: '0.00', ratioBps: 10000, overBudget: false } },
  ])('已设置预算的进度：$name', async ({ amountMinor, spentMinor, amount, progress }) => {
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor, version: 3 });
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: spentMinor.toString() }]);
    const response = await get(`period=week&start=${start}`).expect(200);
    expect(response.body.data.budget).toEqual({ amount, version: 3 });
    expect(response.body.data.progress).toEqual(progress);
  });

  it('比例封顶，不让极端超支超出安全整数', async () => {
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 1n, version: 1 });
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: '999999999999' }]);
    const response = await get(`period=week&start=${start}`).expect(200);
    expect(response.body.data.progress).toEqual({
      spent: '9999999999.99', remaining: '-9999999999.98', ratioBps: 1000000, overBudget: true,
    });
  });

  it('聚合失败返回 503，不把数据库故障当作零支出', async () => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 150_000n, version: 1 });
    tx.$queryRaw.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('private_driver_detail', { code: 'P2010', clientVersion: 'test',
        meta: { driverAdapterError: { cause: { originalCode: '1146', originalMessage: 'private_parameter_detail' } } } }),
    );
    try {
      const response = await get(`period=week&start=${start}`).expect(503);
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(log).toHaveBeenCalledWith('预算事务结果不可确认，Prisma 错误码=P2010，驱动错误码=1146');
      expect(JSON.stringify(log.mock.calls)).not.toContain('private_driver_detail');
      expect(JSON.stringify(log.mock.calls)).not.toContain('private_parameter_detail');
      expect(response.text).not.toContain('private_driver_detail');
    } finally { log.mockRestore(); }
  });

  it.each([
    { name: '空结果集', rows: [] },
    { name: '空字段', rows: [{ spentMinor: null }] },
    { name: '缺字段', rows: [{}] },
    { name: '不是数组', rows: { spentMinor: '0' } },
    { name: '小数文本', rows: [{ spentMinor: '1.25' }] },
    { name: '负数文本', rows: [{ spentMinor: '-1' }] },
    { name: '前导零', rows: [{ spentMinor: '01' }] },
    { name: '非数字', rows: [{ spentMinor: 'abc' }] },
    { name: '空串', rows: [{ spentMinor: '' }] },
    { name: '数值类型', rows: [{ spentMinor: 0 }] },
    { name: '多余行', rows: [{ spentMinor: '0' }, { spentMinor: '0' }] },
  ])('异常聚合结果按失败处理，不退化为零支出：$name', async ({ rows }) => {
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 150_000n, version: 1 });
    tx.$queryRaw.mockResolvedValueOnce(rows);
    const response = await get(`period=week&start=${start}`).expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.body).not.toHaveProperty('data');
  });

  it('合法零与超过安全整数的合计都按精确值返回', async () => {
    tx.budget.findUnique.mockReturnValue({ amountMinor: 150_000n, version: 1 });
    tx.$queryRaw.mockImplementationOnce(async () => [{ spentMinor: '0' }]);
    expect((await get(`period=week&start=${start}`).expect(200)).body.data.progress.spent).toBe('0.00');
    // 9_099_999_999_999_999 分已超过 Number.MAX_SAFE_INTEGER
    tx.$queryRaw.mockImplementationOnce(async () => [{ spentMinor: '9099999999999999' }]);
    const huge = await get(`period=week&start=${start}`).expect(200);
    expect(huge.body.data.progress).toEqual({
      spent: '90999999999999.99', remaining: '-90999999998499.99', ratioBps: 1000000, overBudget: true,
    });
  });

  it('计划合计归零后释放预算占用，实际支出保持不变', async () => {
    const budget = { amountMinor: 100_000n, version: 1 };
    tx.budget.findUnique.mockReturnValueOnce(budget).mockReturnValueOnce(budget);
    const read = () => getWithPlanned('period=month&start=2026-11-01').expect(200);
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: '18990' }]).mockResolvedValueOnce([{ plannedMinor: '29900' }])
      .mockResolvedValueOnce([{ spentMinor: '18990' }]).mockResolvedValueOnce([{ plannedMinor: '0' }]);
    const before = (await read()).body.data.progress;
    const after = (await read()).body.data.progress;
    expect(before.allocation.remaining).toBe('511.10');
    expect(after).toEqual({ ...before, allocation: {
      planned: '0.00', remaining: '810.10', ratioBps: 1899, overBudget: false,
    } });
    expect(after.spent).toBe('189.90');
  });

  it('带请求头的月查询返回 allocation，顶层仍是实际支出口径', async () => {
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 150_000n, version: 2 });
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: '42050' }])
      .mockResolvedValueOnce([{ plannedMinor: '29900' }]);
    const response = await getWithPlanned('period=month&start=2026-11-01').expect(200);
    expect(response.body.data.progress).toEqual({
      spent: '420.50', remaining: '1079.50', ratioBps: 2803, overBudget: false,
      allocation: { planned: '299.00', remaining: '780.50', ratioBps: 4796, overBudget: false },
    });
    // 两次聚合都在同一只读事务里完成。
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(sessions.authorizeRead).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: '缺少请求头', query: 'period=month&start=2026-11-01', value: undefined },
    { name: '周查询带请求头', query: `period=week&start=${start}`, value: 'true' },
    { name: '请求头值不是 true', query: 'period=month&start=2026-11-01', value: '1' },
    { name: '请求头值为大写 TRUE', query: 'period=month&start=2026-11-01', value: 'TRUE' },
  ])('$name 都不返回 allocation，也不查询计划表', async ({ query, value }) => {
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 150_000n, version: 2 });
    const response = value === undefined
      ? await get(query).expect(200)
      : await getWithPlanned(query, value).expect(200);
    expect(response.body.data.progress.allocation).toBeUndefined();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('未设置预算时仍返回计划合计，allocation 的余量与比例为空', async () => {
    tx.budget.findUnique.mockReturnValueOnce(null);
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: '0' }])
      .mockResolvedValueOnce([{ plannedMinor: '29900' }]);
    const response = await getWithPlanned('period=month&start=2026-11-01').expect(200);
    expect(response.body.data.progress).toEqual({
      spent: '0.00', remaining: null, ratioBps: null, overBudget: false,
      allocation: { planned: '299.00', remaining: null, ratioBps: null, overBudget: false },
    });
  });

  it('计划聚合失败返回 503，不把故障当成零计划', async () => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 150_000n, version: 2 });
    tx.$queryRaw.mockResolvedValueOnce([{ spentMinor: '42050' }])
      .mockResolvedValueOnce([{ plannedMinor: 'not-a-number' }]);
    try {
      const response = await getWithPlanned('period=month&start=2026-11-01').expect(503);
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      log.mockRestore();
    }
  });

  it('未知服务端异常返回统一 500，响应和日志都不含内部指纹', async () => {
    const fingerprint = 'private_budget_fingerprint_fixture';
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      tx.budget.findUnique.mockImplementationOnce(() => { throw new Error(fingerprint); });
      const response = await get(`period=week&start=${start}`).expect(500);
      expect(response.body.error.code).toBe('INTERNAL_ERROR');
      expect(response.text).not.toContain(fingerprint);
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain(fingerprint);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    `period=week&start=${start}&ownerId=victim`, `period=week&start=${start}&period=month`,
    'period=week&start=2026-12-29', 'period=month&start=9999-12-01', 'period=month&start=2026-02-29',
    'period=month&start=0999-12-01', 'period=day&start=2026-11-01', 'period=month',
  ])('拒绝非法 GET 查询 %s', async (query) => {
    expect((await get(query).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
    expect(tx.budget.findUnique).not.toHaveBeenCalled();
  });

  it('GET 带普通请求体返回 400，超过全局大小限制时返回 413', async () => {
    const url = `period=week&start=${start}`;
    expect((await get(url).type('json').send('{"unexpected":true}').expect(400)).body.error.code)
      .toBe('VALIDATION_ERROR');
    const body = `{"padding":"${'x'.repeat(110000)}"}`;
    expect((await get(url).type('json').send(body).expect(413)).body.error.code).toBe('HTTP_ERROR');
    expect(tx.budget.findUnique).not.toHaveBeenCalled();
  });

  it('拒绝缺失和重复幂等键', async () => {
    expect((await put().send(body).expect(400)).body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    // Node exposes duplicate custom headers as a comma-separated value.
    const duplicate = ['a'.repeat(32), 'b'.repeat(32)].join(', ');
    expect((await put().set('Idempotency-Key', duplicate).send(body).expect(400)).body.error.code)
      .toBe('INVALID_IDEMPOTENCY_KEY');
  });

  it.each(['-1', '01', '0.001', ' 0', '+1', '1e2', '1\n', '10000000000', 0])('拒绝非法金额 %j', async (amount) => {
    const response = await put().set('Idempotency-Key', 'a'.repeat(32)).send({ ...body, amount }).expect(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('拒绝原始 JSON 重复字段、伪造归属和 PUT 查询参数', async () => {
    const key = 'a'.repeat(32);
    const bad = JSON.stringify(body).replace('"amount":"0"', '"amount":"1","amou\\u006et":"0"');
    for (const response of [
      await put().set('Idempotency-Key', key).type('json').send(bad).expect(400),
      await put().set('Idempotency-Key', key).send({ ...body, userId: 'victim' }).expect(400),
      await put('/budgets?userId=victim').set('Idempotency-Key', key).send(body).expect(400),
    ]) expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  describe('#175 清除预算 DELETE /budgets', () => {
    const key = 'k'.repeat(32);
    const del = (path = `/budgets?period=week&start=${start}`, version = '2', idempotencyKey = key) =>
      request(app.getHttpServer()).delete(path).set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', idempotencyKey).set('x-budget-version', version);

    it('删除预算行并返回未设置形状，保留操作证据与 no-store', async () => {
      tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 10_000n, version: 2 });
      const response = await del().expect(200);
      expect(response.body).toEqual({ data: { period: 'week', start, end: '2027-01-04', budget: null } });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(sessions.authorizeWrite).toHaveBeenCalledWith(tx, identity);
      expect(tx.budget.deleteMany).toHaveBeenCalledWith({ where: { userId: identity.userId, period: 'week',
        startOn: new Date('2026-12-28T00:00:00Z'), version: 2 } });
      const created = (createdData() as { data: Record<string, unknown> }).data;
      expect(created).toMatchObject({ userId: identity.userId, operation: 'delete', version: 2,
        source: 'api', receiptAmountMinor: null, receiptExpiresAt: null });
      expect(created.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(created.keyHash).not.toContain(key);
    });

    it('未设置预算返回 404，版本不一致返回 409，且都不写操作证据', async () => {
      tx.budget.findUnique.mockReturnValueOnce(null);
      expect((await del().expect(404)).body.error.code).toBe('NOT_FOUND');
      tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 10_000n, version: 3 });
      expect((await del().expect(409)).body.error.code).toBe('BUDGET_VERSION_CONFLICT');
      expect(tx.budget.deleteMany).not.toHaveBeenCalled();
      expect(tx.budgetOperation.create).not.toHaveBeenCalled();
    });

    it('同键同语义重放首次结果，不再次删除；同键异语义（含此前用于 PUT）返回 409', async () => {
      // 首次删除写入一条 delete 证据，后续重放据此返回首次结果。
      tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 10_000n, version: 2 });
      const first = await del().expect(200);
      const saved = (createdData() as { data: Record<string, unknown> }).data;
      expect(saved.operation).toBe('delete');
      tx.budgetOperation.findUnique.mockResolvedValueOnce(saved);
      const replay = await del().expect(200);
      expect(replay.body).toEqual(first.body);
      expect(tx.budget.deleteMany).toHaveBeenCalledTimes(1);

      tx.budgetOperation.findUnique.mockResolvedValueOnce({ ...saved, operation: 'put' });
      expect((await del().expect(409)).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
      tx.budgetOperation.findUnique.mockResolvedValueOnce({ ...saved, fingerprint: 'f'.repeat(64) });
      expect((await del().expect(409)).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(tx.budget.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('拒绝缺失或非法幂等键、非法周期与版本头、请求体', async () => {
      for (const response of [
        await request(app.getHttpServer()).delete(`/budgets?period=week&start=${start}`)
          .set('Authorization', `Bearer ${token}`).set('x-budget-version', '1').expect(400),
        await del(`/budgets?period=week&start=${start}`, '1', 'short').expect(400),
      ]) expect(response.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
      for (const version of ['0', '-1', '01', '1.5', 'abc', '']) {
        expect((await del(`/budgets?period=week&start=${start}`, version).expect(400)).body.error.code)
          .toBe('VALIDATION_ERROR');
      }
      for (const path of [
        `/budgets?period=week&start=2026-12-29`, `/budgets?period=week&start=${start}&ownerId=victim`,
        `/budgets?period=week&start=${start}&period=month`, `/budgets?period=day&start=2026-11-01`, '/budgets',
      ]) expect((await del(path).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
      expect((await del().send({ amount: '0' }).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
      expect(tx.budget.findUnique).not.toHaveBeenCalled();
    });

    it('无效会话返回 401，不进入业务事务', async () => {
      sessions.authenticate.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
      const response = await request(app.getHttpServer()).delete(`/budgets?period=week&start=${start}`)
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('x-budget-version', '1').expect(401);
      expect(response.body.error.code).toBe('AUTHENTICATION_FAILED');
      expect(tx.budget.findUnique).not.toHaveBeenCalled();
    });

    it('数据库故障返回 503，不伪报清除成功', async () => {
      const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      tx.budget.findUnique.mockImplementationOnce(() => {
        throw new Prisma.PrismaClientKnownRequestError('private_driver_detail', { code: 'P2010', clientVersion: 'test' });
      });
      try {
        const response = await del().expect(503);
        expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
        expect(response.text).not.toContain('private_driver_detail');
      } finally { log.mockRestore(); }
    });

    it.each([1, 3])('旧服务重建 v1，已清除到 v%i 时拒绝旧版本修改和删除', async (version) => {
      tx.budgetOperation.findFirst.mockResolvedValue({ version });
      tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 9500n, version: 1 });
      const update = await put().set('Idempotency-Key', key).send({ ...body, amount: '12', expectedVersion: 1 });
      const remove = await del(undefined, '1', 'd'.repeat(32));
      for (const result of [update, remove]) {
        expect(result.status).toBe(409);
        expect(result.body.error.code).toBe('BUDGET_VERSION_CONFLICT');
      }
      expect(tx.budget.updateMany).not.toHaveBeenCalled();
      expect(tx.budget.deleteMany).not.toHaveBeenCalled();
      expect(tx.budgetOperation.create).not.toHaveBeenCalled();
    });

    it('清除后重新设置沿用该周期最大版本继续递增，首次设置仍从 1 开始', async () => {
      tx.budgetOperation.aggregate.mockResolvedValueOnce({ _max: { version: null } });
      const first = await put().set('Idempotency-Key', key).send({ ...body, amount: '10.00' }).expect(200);
      expect(first.body.data.budget).toEqual({ amount: '10.00', version: 1 });

      // 清除 v1 后再次设置：最大历史版本为 1，新版本必须是 2。
      tx.budget.findUnique.mockReturnValueOnce({ amountMinor: 1000n, version: 1 });
      await del(`/budgets?period=week&start=${start}`, '1', 'd'.repeat(32)).expect(200);
      tx.budgetOperation.aggregate.mockResolvedValueOnce({ _max: { version: 1 } });
      const again = await put().set('Idempotency-Key', 'n'.repeat(32))
        .send({ ...body, amount: '20.00', expectedVersion: 0 }).expect(200);
      expect(again.body.data.budget).toEqual({ amount: '20.00', version: 2 });
      expect(tx.budget.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({
        userId: identity.userId, period: 'week', startOn: new Date('2026-12-28T00:00:00Z'),
        amountMinor: 2000n, version: 2,
      }) });
      // 已清除的周期拿着旧版本清除会因无预算行返回 404，而不是删掉新预算。
      tx.budget.findUnique.mockReturnValueOnce(null);
      expect((await del(`/budgets?period=week&start=${start}`, '1', 'e'.repeat(32)).expect(404)).body.error.code)
        .toBe('NOT_FOUND');
    });
  });
});
