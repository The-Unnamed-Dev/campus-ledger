import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import mariadb from 'mariadb';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';

const week = { period: 'week', start: '2026-12-28', amount: '0', expectedVersion: 0 };
const month = { period: 'month', start: '2026-12-01', amount: '9999999999.99', expectedVersion: 0 };

async function oldRuntime(root) {
  const baseline = process.env.BUDGET_BASELINE_SERVER;
  if (!baseline) return null;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(git(baseline, 'status', '--porcelain', '--untracked-files=no'), '');
  // 合并之后 merge-base 已包含进度功能，不能再把它当作不含 progress 的旧版。
  // 基线必须是当前版本的祖先；是否具备旧语义由真实 HTTP 响应继续验证。
  git(root, 'merge-base', '--is-ancestor', git(baseline, 'rev-parse', 'HEAD'), 'HEAD');
  const require = createRequire(resolve(baseline, 'package.json'));
  const { Test: test } = await import(pathToFileURL(require.resolve('@nestjs/testing')).href);
  const code = (file) => import(pathToFileURL(resolve(baseline, 'dist', file)).href);
  const { AppModule: module } = await code('app.module.js');
  const { configureApp: configure } = await code('bootstrap.js');
  const { AUTH_CONFIG: auth } = await code('auth/auth-config.js');
  return { test, module, configure, auth };
}

/**
 * 「预算路由上线前」的旧实例：用于演练 404 回退路径（Spec 04 与恢复手册）。
 * 与 oldRuntime 的区别是它**不含**预算路由，因此 GET/PUT 必须 404，
 * 而另一代基线已注册路由、只缺 progress——两者是不同代基线，不能互相替代。
 */
async function preRouteRuntime(root) {
  const baseline = process.env.BUDGET_PREROUTE_BASELINE_SERVER;
  if (!baseline) return null;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(git(baseline, 'status', '--porcelain', '--untracked-files=no'), '');
  git(root, 'merge-base', '--is-ancestor', git(baseline, 'rev-parse', 'HEAD'), 'HEAD');
  // 语义校验：该基线不得包含预算控制器，否则说明指向了错误的提交。
  assert.equal(existsSync(resolve(baseline, 'dist/budgets/budgets.controller.js')), false,
    'BUDGET_PREROUTE_BASELINE_SERVER 必须指向预算路由上线之前的构建');
  const require = createRequire(resolve(baseline, 'package.json'));
  const { Test: test } = await import(pathToFileURL(require.resolve('@nestjs/testing')).href);
  const code = (file) => import(pathToFileURL(resolve(baseline, 'dist', file)).href);
  const { AppModule: module } = await code('app.module.js');
  const { configureApp: configure } = await code('bootstrap.js');
  const { AUTH_CONFIG: auth } = await code('auth/auth-config.js');
  return { test, module, configure, auth, sha: git(baseline, 'rev-parse', '--short', 'HEAD') };
}

export async function budgetChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { BudgetReadPrismaService } = await code('budgets/budget-read-prisma.service.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { BudgetCleanupService } = await code('budgets/budget-cleanup.service.js');
  // #59 的进度检查需要走已交付的账目编辑/删除入口，因此开启写能力。
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const deploy = await migrate({ root, env });
  assert.equal(deploy.code, 0, deploy.output);
  const previousEnv = new Map(['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'TZ'].map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '3001';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const authConfig = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async ({ test, module, configure, auth }) => {
    const built = await test.createTestingModule({ imports: [module] }).overrideProvider(auth).useValue(authConfig)
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    const app = built.createNestApplication();
    app.useLogger(false);
    configure(app);
    try { await app.init(); return app; }
    catch (error) { await app.close(); throw error; }
  };
  const openCurrent = () => open({ test: Test, module: AppModule, configure: configureApp, auth: AUTH_CONFIG });
  let app, peer, legacy;
  try {
    app = await openCurrent();
    peer = await openCurrent();
    const prisma = app.get(PrismaService);
    const budgetReads = app.get(BudgetReadPrismaService);
    const password = 'budget fixture password';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['a', 'b'].map((account) => ({ id: ledgerId(), account: `budget_fixture_${account}`, passwordHash }));
    await prisma.user.createMany({ data: users });
    const tokens = [];
    for (const { account } of users) {
      const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
        .send({ account, password }).expect(200);
      tokens.push(login.body.data.token);
    }
    const get = (cycle = week, token = tokens[0], target = app) => request(target.getHttpServer())
      .get(`/budgets?period=${cycle.period}&start=${cycle.start}`).set('Authorization', `Bearer ${token}`);
    const put = (input, key = ledgerKey(), token = tokens[0], target = app) => request(target.getHttpServer())
      .put('/budgets').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(input);
    const remove = (cycle = week, version, key = ledgerKey(), token = tokens[0], target = app) => request(target.getHttpServer())
      .delete(`/budgets?period=${cycle.period}&start=${cycle.start}`).set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).set('x-budget-version', String(version));
    const waitForAggregate = async (pending) => {
      let finished = false;
      void pending.then(() => { finished = true; }, () => { finished = true; });
      for (const deadline = Date.now() + 3500; Date.now() < deadline;) {
        assert.equal(finished, false, '请求在观察到聚合前已结束');
        const running = await instance.query(database,
          "SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE DB = ? AND COMMAND <> 'Sleep' AND INFO IS NOT NULL", [database]);
        if (running.some((row) => /SUM\s*\(\s*amount_minor\s*\)/i.test(row.info))) return () => finished;
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }
      assert.fail('未观察到真实预算聚合 SQL');
    };
    const lookup = (cycle = week) => ({ userId: users[0].id, period: cycle.period, startOn: new Date(`${cycle.start}T00:00:00Z`) });
    const weekKey = ledgerKey(), monthKey = ledgerKey();

    await check('预算 HTTP：无会话拒绝、未设置、零元、最小单位、上限和本人隔离', async () => {
      await request(app.getHttpServer()).get('/budgets?period=week&start=2026-12-28').expect(401);
      assert.deepEqual((await get().expect(200)).body.data, {
        period: 'week', start: week.start, end: '2027-01-04', budget: null,
        progress: { spent: '0.00', remaining: null, ratioBps: null, overBudget: false },
      });
      const first = await put(week, weekKey).expect(200);
      assert.equal(first.headers['cache-control'], 'no-store');
      assert.deepEqual(first.body.data.budget, { amount: '0.00', version: 1 });
      // 保存响应不携带进度（Spec 04 §3.3 / Spec 07 §2.3）
      assert.equal(first.body.data.progress, undefined);
      assert.deepEqual((await get().expect(200)).body.data.budget, first.body.data.budget);
      assert.equal((await get(week, tokens[1]).expect(200)).body.data.budget, null);
      assert.deepEqual((await put({ ...week, amount: '0.01' }, weekKey, tokens[1]).expect(200)).body.data.budget,
        { amount: '0.01', version: 1 });
      assert.deepEqual((await put(month, monthKey).expect(200)).body.data.budget, { amount: month.amount, version: 1 });
      assert.equal((await get({ ...week, start: '2027-01-04' }).expect(200)).body.data.budget, null);
      assert.deepEqual((await get().expect(200)).body.data.budget, first.body.data.budget);
      assert.equal((await put({ ...week, userId: users[1].id }).expect(400)).body.error.code, 'VALIDATION_ERROR');
    });

    await check('预算日期：周/月同日起点不互相覆盖，闰日、最高边界及进程/数据库时区独立', async () => {
      const monday = { ...week, start: '2024-01-01', amount: '0.01' };
      const january = { ...monday, period: 'month', amount: '1.00' };
      await put(monday).expect(200);
      await put(january).expect(200);
      const transaction = budgetReads.$transaction.bind(budgetReads);
      const localZone = process.env.TZ;
      try {
        for (const [zone, offset] of [['America/Los_Angeles', '+12:00'], ['Asia/Shanghai', '-07:00']]) {
          process.env.TZ = zone;
          budgetReads.$transaction = (work, options) => transaction(async (tx) => {
            await tx.$executeRaw`SET SESSION time_zone = ${offset}`;
            try { return await work(tx); }
            finally { await tx.$executeRaw`SET SESSION time_zone = '+00:00'`; }
          }, options);
          assert.deepEqual((await get(monday).expect(200)).body.data.budget, { amount: '0.01', version: 1 });
          assert.deepEqual((await get(january).expect(200)).body.data.budget, { amount: '1.00', version: 1 });
          const leap = { period: 'week', start: '2024-02-26' };
          assert.equal((await get(leap).expect(200)).body.data.end, '2024-03-04');
          assert.equal((await get({ period: 'month', start: '9999-11-01' }).expect(200)).body.data.end, '9999-12-01');
          await get({ period: 'month', start: '9999-12-01' }).expect(400);
          await get({ period: 'week', start: '9999-12-27' }).expect(400);
        }
      } finally {
        budgetReads.$transaction = transaction;
        if (localZone === undefined) delete process.env.TZ; else process.env.TZ = localZone;
      }
      const dates = await instance.query(database, "SELECT period,CAST(start_on AS CHAR) AS start FROM budgets WHERE start_on='2024-01-01' ORDER BY period");
      assert.deepEqual(dates, [{ period: 'week', start: '2024-01-01' }, { period: 'month', start: '2024-01-01' }]);
    });

    await check('预算并发：跨服务实例首次设置和同版更新各仅一方成功', async () => {
      const input = { ...week, start: '2026-11-09', amount: '1.01' };
      for (const expectedVersion of [0, 1]) {
        const responses = await Promise.all([
          put({ ...input, expectedVersion }), put({ ...input, expectedVersion, amount: '2.02' }, ledgerKey(), tokens[0], peer),
        ]);
        assert.deepEqual(responses.map((res) => res.status).sort(), [200, 409]);
        assert.equal(responses.find((res) => res.status === 409).body.error.code, 'BUDGET_VERSION_CONFLICT');
        assert.deepEqual((await get(input).expect(200)).body.data.budget,
          responses.find((res) => res.status === 200).body.data.budget);
      }
      assert.equal(await prisma.budget.count({ where: lookup(input) }), 1);
      assert.equal(await prisma.budgetOperation.count({ where: lookup(input) }), 2);
    });

    await check('预算并发：同键跨实例只写一次，重放保留首次结果并检查语义', async () => {
      const input = { ...week, start: '2026-11-16', amount: '1.01' }, key = ledgerKey();
      const responses = await Promise.all([put(input, key), put(input, key, tokens[0], peer)]);
      assert.ok(responses.every((res) => res.status === 200));
      assert.deepEqual(responses[0].body, responses[1].body);
      assert.equal(responses[0].body.data.progress, undefined);
      assert.equal(await prisma.budgetOperation.count({ where: lookup(input) }), 1);
      const current = await put({ ...week, amount: '1', expectedVersion: 1 }).expect(200);
      assert.deepEqual(current.body.data.budget, { amount: '1.00', version: 2 });
      assert.deepEqual((await put({ ...week, amount: '0.00' }, weekKey).expect(200)).body.data.budget, { amount: '0.00', version: 1 });
      assert.equal((await put({ ...week, amount: '0.01' }, weekKey).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal((await put({ ...month, amount: '0' }, weekKey).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
    });

    await check('预算处理中：等待原事务退出，Retry-After 后按原键重放', async () => {
      const key = ledgerKey(), input = { ...week, start: '2026-11-23', amount: '7.00' };
      const transaction = prisma.$transaction.bind(prisma);
      let release, completed;
      const held = new Promise((resolve) => { release = resolve; });
      const committed = new Promise((resolve) => { completed = resolve; });
      prisma.$transaction = async (...args) => {
        const value = await transaction(...args);
        if (value?.budget?.amount === '7.00') { completed(); await held; }
        return value;
      };
      const first = put(input, key).timeout(15000).then((response) => response);
      try {
        await Promise.race([committed, first.then(() => assert.fail('fixture did not reach commit'))]);
        const response = await put(input, key).expect(409);
        assert.equal(response.body.error.code, 'REQUEST_IN_PROGRESS');
        assert.equal(response.headers['retry-after'], '1');
      } finally {
        release();
        prisma.$transaction = transaction;
        assert.equal((await first).status, 200);
      }
      assert.deepEqual((await put(input, key).expect(200)).body, (await first).body);
      assert.equal(await prisma.budgetOperation.count({ where: lookup(input) }), 1);
    });

    await check('预算故障：审计插入失败整体回滚，保留原键重试', async () => {
      const input = { ...week, start: '2026-11-30', amount: '4.00' }, key = ledgerKey();
      await instance.query(database, `CREATE TRIGGER budget_fixture_fail BEFORE INSERT ON budget_operations
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic audit failure'`);
      try {
        assert.equal((await put(input, key).expect(503)).body.error.code, 'SERVICE_UNAVAILABLE');
        assert.equal((await get(input).expect(200)).body.data.budget, null);
        assert.equal(await prisma.budgetOperation.count({ where: lookup(input) }), 0);
      } finally { await instance.query(database, 'DROP TRIGGER budget_fixture_fail'); }
      assert.deepEqual((await put(input, key).expect(200)).body.data.budget, { amount: '4.00', version: 1 });
    });

    await check('预算查询故障：数据库读取失败不会返回伪造空预算', async () => {
      await instance.query(database, 'RENAME TABLE budgets TO fixture_budgets_unavailable');
      try { assert.equal((await get().expect(503)).body.error.code, 'SERVICE_UNAVAILABLE'); }
      finally { await instance.query(database, 'RENAME TABLE fixture_budgets_unavailable TO budgets'); }
      assert.deepEqual((await get().expect(200)).body.data.budget, { amount: '1.00', version: 2 });
    });

    await check('预算回执：24h 内保持，过期只清首次金额，重放不续期或重复写入', async () => {
      const cleanup = app.get(BudgetCleanupService);
      const rows = await prisma.budgetOperation.findMany();
      const created = Math.min(...rows.map((row) => row.createdAt.getTime()));
      assert.equal((await cleanup.cleanExpiredReceipts(new Date(created + 24 * 3600000 - 1))).cleared, 0);
      const weekRow = rows.find((row) => row.userId === users[0].id && row.period === 'week' && row.version === 1 && row.startOn.toISOString().startsWith(week.start));
      assert.ok(weekRow);
      await put(week, weekKey).expect(200);
      const stored = () => prisma.budgetOperation.findUniqueOrThrow({ where: { userId_keyHash: { userId: weekRow.userId, keyHash: weekRow.keyHash } } });
      assert.deepEqual((await stored()).receiptExpiresAt, weekRow.receiptExpiresAt);
      const expiry = Math.max(...rows.map((row) => row.receiptExpiresAt.getTime()));
      assert.ok(expiry < created + 48 * 3600000);
      const [cleared, overlap] = await Promise.all([cleanup.cleanExpiredReceipts(new Date(expiry)), put(week, weekKey)]);
      assert.deepEqual(cleared, { cleared: rows.length, complete: true });
      if (overlap.status === 200) assert.deepEqual(overlap.body.data.budget, { amount: '0.00', version: 1 });
      else assert.equal(overlap.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      assert.deepEqual(await stored(), { ...weekRow, receiptAmountMinor: null, receiptExpiresAt: null });
      assert.deepEqual(await cleanup.cleanExpiredReceipts(new Date(expiry)), { cleared: 0, complete: true });
      assert.equal((await put(week, weekKey).expect(409)).body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      assert.equal((await put({ ...week, amount: '3' }, weekKey).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual((await put(month, monthKey).expect(200)).body.data.budget, { amount: month.amount, version: 1 });
      assert.equal(await prisma.budgetOperation.count(), rows.length);
    });

    const unknownKey = ledgerKey(), unknownInput = { ...week, start: '2026-12-07', amount: '19.01' };
    await check('预算结果未知：提交后丢失确认，重启后原键确认且不会重复写入', async () => {
      const transaction = prisma.$transaction.bind(prisma);
      prisma.$transaction = async (...args) => {
        const value = await transaction(...args);
        if (value?.budget?.amount === '19.01') throw new Error('synthetic acknowledgement loss after commit');
        return value;
      };
      try { assert.equal((await put(unknownInput, unknownKey).expect(503)).body.error.code, 'SERVICE_UNAVAILABLE'); }
      finally { prisma.$transaction = transaction; }
      assert.equal(await prisma.budgetOperation.count({ where: lookup(unknownInput) }), 1);
      // 记录新版首次保存的完整回执，用于与旧实例重放逐字段对比。
      const savedBody = (await put(unknownInput, unknownKey).expect(200)).body;
      await app.close(); app = undefined;
      // 两代基线要分开演练：本段是「预算路由已上线、进度未上线」的一代。
      const old = await oldRuntime(root);
      if (old) {
        legacy = await open(old);
        // 预算路由已上线的旧实例返回 200 但缺少 progress。
        // 依赖进度的客户端必须把它识别为"能力缺失"，不能当成零支出。
        const legacyGet = await get(unknownInput, tokens[0], legacy).expect(200);
        assert.equal(legacyGet.body.data.progress, undefined);
        assert.deepEqual(legacyGet.body.data.budget, { amount: '19.01', version: 1 });
        // 旧实例的同键重放必须与新版首次保存的回执完全一致，而不只是"没有 progress"。
        const legacyReplay = await put(unknownInput, unknownKey, tokens[0], legacy).expect(200);
        assert.deepEqual(legacyReplay.body, savedBody);
        assert.equal(legacyReplay.body.data.progress, undefined);
        for (const route of ['/healthz', '/readyz', '/auth/me', '/categories', '/ledger/entries']) {
          await request(legacy.getHttpServer()).get(route).set('Authorization', `Bearer ${tokens[0]}`).expect(200);
        }
        await request(legacy.getHttpServer()).post('/categories').set('Authorization', `Bearer ${tokens[0]}`)
          .set('Idempotency-Key', ledgerKey()).send({ name: '旧服务写入', icon: 'food', direction: 'expense' }).expect(201);
        await legacy.close(); legacy = undefined;
        console.log('PASS 独立构建旧主干：升级后既有接口读写兼容，旧实例 budget 响应缺少 progress 且未改写已提交结果');
      }
      // 另一代基线：预算路由尚未上线，GET/PUT 必须 404（Spec 04 与恢复手册的路径）。
      const preRoute = await preRouteRuntime(root);
      let earlyInput, earlyKey;
      if (preRoute) {
        const early = await open(preRoute);
        try {
          earlyInput = { period: 'week', start: '2026-03-02', amount: '10.00', expectedVersion: 0 };
          earlyKey = ledgerKey();
          await get(earlyInput, tokens[0], early).expect(404);
          await put(earlyInput, earlyKey, tokens[0], early).expect(404);
          console.log(`PASS 预算路由上线前的旧实例（${preRoute.sha}）：GET/PUT 返回 404，未写入预算`);
        } finally { await early.close(); }
      }
      app = await openCurrent();
      if (earlyInput) {
        // 切回新版本：旧实例从未接受过该请求，原键应当正常创建。
        const created = await put(earlyInput, earlyKey).expect(200);
        assert.deepEqual(created.body.data.budget, { amount: '10.00', version: 1 });
        console.log('PASS 切回新版本后同一原键正常创建预算');
      }
      assert.deepEqual((await put(unknownInput, unknownKey).expect(200)).body.data.budget, { amount: '19.01', version: 1 });
      assert.equal(await app.get(PrismaService).budgetOperation.count({ where: lookup(unknownInput) }), 1);
    });

    // #59：进度由数据库聚合本人有效支出，不在 Node 里累计分页明细。
    const progressCycle = { period: 'week', start: '2027-03-01' };
    const newEntry = (input, token = tokens[0]) => request(app.getHttpServer())
      .post('/ledger/entries').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', ledgerKey()).send(input);
    const spend = async (amount, occurredOn, direction = 'expense', token = tokens[0]) =>
      (await newEntry({ amount, direction, occurredOn }, token).expect(201)).body.data;
    const progressOf = async (cycle = progressCycle, token = tokens[0]) =>
      (await get(cycle, token).expect(200)).body.data.progress;

    await check('预算进度：聚合本人有效支出，含未分类，排除收入/周期外/他人', async () => {
      await put({ ...progressCycle, amount: '100.00', expectedVersion: 0 }).expect(200);
      await spend('10.10', '2027-03-01');
      await spend('20.20', '2027-03-07');
      await spend('0.01', '2027-03-03');
      await spend('999.00', '2027-03-02', 'income');
      await spend('50.00', '2027-03-02', 'expense', tokens[1]);
      await spend('7.77', '2027-02-28');
      await spend('8.88', '2027-03-08');
      assert.deepEqual(await progressOf(),
        { spent: '30.31', remaining: '69.69', ratioBps: 3031, overBudget: false });
      // 他人只看到自己的支出，且未设置预算不伪造额度
      const peer = (await get(progressCycle, tokens[1]).expect(200)).body.data;
      assert.equal(peer.budget, null);
      assert.deepEqual(peer.progress, { spent: '50.00', remaining: null, ratioBps: null, overBudget: false });
    });

    await check('预算进度：超预算剩余为负，零预算不除零也不伪装成未设置', async () => {
      await put({ ...progressCycle, amount: '10.00', expectedVersion: 1 }).expect(200);
      assert.deepEqual(await progressOf(),
        { spent: '30.31', remaining: '-20.31', ratioBps: 30310, overBudget: true });
      await put({ ...progressCycle, amount: '0', expectedVersion: 2 }).expect(200);
      assert.deepEqual((await get(progressCycle).expect(200)).body.data,
        { period: 'week', start: '2027-03-01', end: '2027-03-08', budget: { amount: '0.00', version: 3 },
          progress: { spent: '30.31', remaining: '-30.31', ratioBps: null, overBudget: true } });
    });

    await check('预算进度：账目编辑与删除后重查反映最新有效支出', async () => {
      await put({ ...progressCycle, amount: '100.00', expectedVersion: 3 }).expect(200);
      const editable = await spend('5.00', '2027-03-04');
      assert.equal((await progressOf()).spent, '35.31');
      const patched = await request(app.getHttpServer()).patch(`/ledger/entries/${editable.id}`)
        .set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', ledgerKey())
        .send({ version: editable.version, amount: '6.00' }).expect(200);
      assert.equal(patched.body.data.amount, '6.00');
      assert.equal((await progressOf()).spent, '36.31');
      const removed = await spend('9.00', '2027-03-05');
      assert.equal((await progressOf()).spent, '45.31');
      await request(app.getHttpServer()).delete(`/ledger/entries/${removed.id}`)
        .set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', ledgerKey())
        .set('x-ledger-version', String(removed.version)).expect(200);
      assert.equal((await progressOf()).spent, '36.31');
      assert.equal(await prisma.ledgerEntry.count({ where: { userId: users[0].id, id: removed.id } }), 0);
    });

    await check('预算进度：聚合失败返回 503，不当作零支出，且不影响预算写入', async () => {
      await instance.query(database, 'RENAME TABLE ledger_entries TO fixture_ledger_entries_unavailable');
      const key = ledgerKey();
      try {
        const response = await get(progressCycle).expect(503);
        assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
        // 读取失败不得回滚或阻塞已提交的预算写入，重放仍保持原形状（无 progress）。
        const written = await put({ ...progressCycle, amount: '88.00', expectedVersion: 4 }, key).expect(200);
        assert.deepEqual(written.body.data.budget, { amount: '88.00', version: 5 });
        assert.equal(written.body.data.progress, undefined);
        const replay = await put({ ...progressCycle, amount: '88.00', expectedVersion: 4 }, key).expect(200);
        assert.deepEqual(replay.body, written.body);
      } finally {
        await instance.query(database, 'RENAME TABLE fixture_ledger_entries_unavailable TO ledger_entries');
      }
      assert.equal((await progressOf()).spent, '36.31');
      assert.equal((await get(progressCycle).expect(200)).body.data.budget.amount, '88.00');
    });

    // #59：跨年、时区、仅收入与超大合计都必须用真实支出验证，不能只核对日期。
    const crossWeek = { period: 'week', start: '2025-12-29' };
    const crossMonth = { period: 'month', start: '2024-12-01' };
    const incomeCycle = { period: 'week', start: '2025-11-03' };

    await check('预算进度：跨年周与月的半开区间、排他 end 由真实支出验证', async () => {
      await put({ ...crossWeek, amount: '1000.00', expectedVersion: 0 }).expect(200);
      await put({ ...crossMonth, amount: '1000.00', expectedVersion: 0 }).expect(200);
      await spend('10.00', '2025-12-28'); // 前一周
      await spend('20.00', '2025-12-29'); // 周起点
      await spend('30.00', '2025-12-31');
      await spend('40.00', '2026-01-01'); // 跨年仍在同一周
      await spend('50.00', '2026-01-04'); // 周内最后一天
      await spend('60.00', '2026-01-05'); // 等于 end，不计入
      assert.deepEqual(await progressOf(crossWeek),
        { spent: '140.00', remaining: '860.00', ratioBps: 1400, overBudget: false });
      // 月区间同样左闭右开，跨年时 end 为 2025-01-01
      await spend('1.00', '2024-11-30');
      await spend('2.00', '2024-12-01');
      await spend('3.00', '2024-12-31');
      await spend('4.00', '2025-01-01');
      assert.deepEqual(await progressOf(crossMonth),
        { spent: '5.00', remaining: '995.00', ratioBps: 50, overBudget: false });
      // 独立连接核对真实账目合计，不采信被测实例自己的说法
      const [weekSum] = await instance.query(database,
        `SELECT CAST(SUM(amount_minor) AS CHAR) AS total FROM ledger_entries
         WHERE user_id = ? AND direction = 'expense'
           AND occurred_on >= '2025-12-29' AND occurred_on < '2026-01-05'`, [users[0].id]);
      assert.equal(weekSum.total, '14000');
      assert.equal(await prisma.ledgerEntry.count({ where: {
        userId: users[0].id, occurredOn: { gte: new Date('2025-12-29T00:00:00.000Z'), lt: new Date('2026-01-05T00:00:00.000Z') },
      } }), 4);
    });

    await check('预算进度：进程与数据库会话时区变化不改变聚合结果', async () => {
      const transaction = budgetReads.$transaction.bind(budgetReads);
      const localZone = process.env.TZ;
      try {
        for (const [zone, offset] of [['America/Los_Angeles', '+12:00'], ['Asia/Shanghai', '-07:00']]) {
          process.env.TZ = zone;
          budgetReads.$transaction = (work, options) => transaction(async (tx) => {
            await tx.$executeRaw`SET SESSION time_zone = ${offset}`;
            try { return await work(tx); }
            finally { await tx.$executeRaw`SET SESSION time_zone = '+00:00'`; }
          }, options);
          assert.deepEqual(await progressOf(crossWeek),
            { spent: '140.00', remaining: '860.00', ratioBps: 1400, overBudget: false });
          assert.deepEqual(await progressOf(crossMonth),
            { spent: '5.00', remaining: '995.00', ratioBps: 50, overBudget: false });
        }
      } finally {
        budgetReads.$transaction = transaction;
        if (localZone === undefined) delete process.env.TZ; else process.env.TZ = localZone;
      }
    });

    // #59：两条失败路径分别验证——执行慢由语句上限截断，等待锁由 socket 上限兜底。
    await check('预算进度：聚合执行超时按语句上限失败，期间同账号鉴权正常', async () => {
      // 用视图注入 SLEEP 让这条聚合真的慢下来。只影响 ledger_entries，
      // 不会像 LOCK TABLES 那样拖住同库其他表的元数据锁。
      await instance.query(database, 'RENAME TABLE `ledger_entries` TO `ledger_entries_slow`');
      await instance.query(database, 'CREATE VIEW `ledger_entries` AS SELECT * FROM `ledger_entries_slow` WHERE SLEEP(6) = 0');
      const started = Date.now();
      try {
        const pending = get(crossWeek).expect(503).then((response) => response);
        const probeStart = Date.now();
        await request(app.getHttpServer()).get('/auth/me')
          .set('Authorization', `Bearer ${tokens[0]}`).expect(200);
        const probeElapsed = Date.now() - probeStart;
        const response = await pending;
        assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
        // 慢查询只在预算这条连接上发生，同账号鉴权不应被拖住。
        assert.ok(probeElapsed < 6000, `慢查询期间 /auth/me 应在 6s 内返回，实际 ${probeElapsed}ms`);
      } finally {
        await instance.query(database, 'DROP VIEW `ledger_entries`');
        await instance.query(database, 'RENAME TABLE `ledger_entries_slow` TO `ledger_entries`');
      }
      const elapsed = Date.now() - started;
      // 语句上限 4000ms：若优化器提示未生效，耗时会被 SLEEP(6) 拉到 6s 以上。
      assert.ok(elapsed < 5500, `聚合应在语句上限内失败，实际 ${elapsed}ms`);
      assert.deepEqual(await progressOf(crossWeek),
        { spent: '140.00', remaining: '860.00', ratioBps: 1400, overBudget: false });
    });

    await check('预算进度：聚合等待表锁时由 socket 上限兜底，解除后立即恢复', async () => {
      // 注意：LOCK TABLES 会连带阻塞同库其他表的元数据锁（实测用户鉴权查询
      // 也在等 MDL），因此本用例只验证「等待锁」路径的端到端时限与恢复，
      // 不用于评估对鉴权的影响——那一点以「执行慢」用例为准。
      const target = new URL(instance.url(database));
      const locker = await mariadb.createConnection({
        host: target.hostname, port: Number(target.port),
        user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
        connectTimeout: 2000, allowPublicKeyRetrieval: true,
      });
      locker.on('error', () => {});
      await locker.query(`USE \`${database}\``);
      await locker.query('LOCK TABLES `ledger_entries` WRITE');
      const started = Date.now();
      // instance 的管理连接带 socketTimeout 30s，空闲跨过该阈值会被驱动断开；
      // 阻塞期间保持心跳，否则后续用例会拿到一条已关闭的连接。
      const keepalive = globalThis.setInterval(() => { instance.query(database, 'SELECT 1').catch(() => {}); }, 8000);
      try {
        const response = await get(crossWeek).expect(503);
        assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
      } finally {
        globalThis.clearInterval(keepalive);
        await locker.query('UNLOCK TABLES').catch(() => {});
        await locker.end().catch(() => {});
      }
      const elapsed = Date.now() - started;
      // 实测：等待表锁不受 MAX_EXECUTION_TIME 约束，Prisma 事务 timeout 也不中断
      // 已发出的语句，mariadb 驱动的 queryTimeout 在 MySQL 上不可用（ER_TIMEOUT_NOT_SUPPORTED），
      // 因此端到端由驱动 socket 上限兜底，实测约 35s（见 Spec 07 §6.5）。
      assert.ok(elapsed >= 3000, `聚合应确实被阻塞，实际仅 ${elapsed}ms`);
      assert.ok(elapsed < 40000, `聚合必须有界失败，实际耗时 ${elapsed}ms`);
      assert.deepEqual(await progressOf(crossWeek),
        { spent: '140.00', remaining: '860.00', ratioBps: 1400, overBudget: false });
    });

    await check('预算进度：聚合执行期间读取不持有账号与会话的排他锁', async () => {
      // 用 SLEEP(6) 让聚合真正执行（语句上限 4s 截断），在窗口内验证两件事：
      // 1) 独立连接对同账号 user 行执行 FOR UPDATE NOWAIT 不应得到 3572（锁冲突）；
      // 2) 同账号的鉴权、预算设置与登出不必等待聚合。
      const putKey = ledgerKey();
      await instance.query(database, 'RENAME TABLE `ledger_entries` TO `ledger_entries_slow`');
      await instance.query(database, 'CREATE VIEW `ledger_entries` AS SELECT * FROM `ledger_entries_slow` WHERE SLEEP(6) = 0');
      let putBody;
      try {
        const pending = get(crossWeek).expect(503).then((response) => response);
        const finished = await waitForAggregate(pending);

        // 与评审相同的判定手段：能拿到 NOWAIT 就说明读取没有占着排他锁。
        const target = new URL(instance.url(database));
        const probe = await mariadb.createConnection({
          host: target.hostname, port: Number(target.port),
          user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
          connectTimeout: 2000, allowPublicKeyRetrieval: true,
        });
        probe.on('error', () => {});
        try {
          await probe.query(`USE \`${database}\``);
          const locked = await probe.query('SELECT id FROM users WHERE id = ? FOR UPDATE NOWAIT', [users[0].id]);
          assert.equal(locked.length, 1);
        } catch (error) {
          assert.fail(`聚合执行期间仍持有账号行锁：${String(error.code ?? error.message)}`);
        } finally {
          await probe.end().catch(() => {});
        }

        const measure = async (label, work) => {
          const startedAt = Date.now();
          const value = await work();
          assert.ok(Date.now() - startedAt < 2000, `${label} 不应等待聚合，实际 ${Date.now() - startedAt}ms`);
          return value;
        };
        await measure('同账号鉴权', () => request(app.getHttpServer()).get('/auth/me')
          .set('Authorization', `Bearer ${tokens[0]}`).expect(200));
        putBody = (await measure('预算设置', () => put(
          { ...crossWeek, amount: '1500.00', expectedVersion: 1 }, putKey).expect(200))).body;
        await measure('登出', () => request(app.getHttpServer()).post('/auth/logout')
          .set('Authorization', `Bearer ${tokens[0]}`).expect(200));
        assert.equal(finished(), false, '同账号操作完成时聚合必须仍在执行');

        const response = await pending;
        assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
      } finally {
        await instance.query(database, 'DROP VIEW `ledger_entries`');
        await instance.query(database, 'RENAME TABLE `ledger_entries_slow` TO `ledger_entries`');
      }

      // 故障解除后：读取恢复，写入沿用原键重试不重复。
      const login = await request(app.getHttpServer()).post('/auth/login')
        .set('Idempotency-Key', ledgerKey()).send({ account: users[0].account, password }).expect(200);
      const fresh = login.body.data.token;
      const recovered = (await get(crossWeek, fresh).expect(200)).body.data;
      assert.deepEqual(recovered.budget, { amount: '1500.00', version: 2 });
      assert.equal(recovered.progress.spent, '140.00');
      assert.deepEqual((await put({ ...crossWeek, amount: '1500.00', expectedVersion: 1 },
        putKey, fresh).expect(200)).body, putBody);
      // 上一步登出撤销了原会话，后续用例改用新会话。
      tokens[0] = fresh;
    });

    await check('预算进度：预算行与支出合计来自同一快照，不出现混读', async () => {
      const snapshot = { period: 'week', start: '2025-09-01' };
      await put({ ...snapshot, amount: '100.00', expectedVersion: 0 }).expect(200);
      await spend('10.00', '2025-09-03');
      // 门闩挂在真实聚合 SQL 即将发出时：预算行已读、快照由产品自己建立，
      // 两项更新的提交时机由测试决定，不再靠 SLEEP 时长与 PROCESSLIST 轮询竞速。
      // 前面的恢复用例重建过 app，读取池要取当前实例，不能用开局缓存的引用。
      const reads = app.get(BudgetReadPrismaService);
      const transaction = reads.$transaction.bind(reads);
      let release, reached, timer, isolation = null, observed = false, budgetSeen = false;
      const gate = new Promise((resolveGate) => { release = resolveGate; });
      const aggregateReady = new Promise((resolveReady, rejectReady) => {
        reached = resolveReady;
        timer = setTimeout(() => rejectReady(new Error('未观察到真实预算聚合 SQL')), 3000);
      });
      reads.$transaction = (work, options) => {
        isolation = options?.isolationLevel ?? null;
        return transaction((tx) => work(new Proxy(tx, {
          get(target, property, receiver) {
            if (property === 'budget') {
              budgetSeen = true;
              return Reflect.get(target, property, receiver);
            }
            if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
            return async (sql, ...args) => {
              const text = Array.isArray(sql) ? sql.join('') : (sql?.sql ?? '');
              if (!observed && /SUM\s*\(\s*amount_minor\s*\)/i.test(text)) {
                observed = true;
                reached();
                await gate;
              }
              return target.$queryRaw(sql, ...args);
            };
          },
        })), options);
      };
      let finished = false;
      const pending = get(snapshot).expect(200).then((response) => response);
      void pending.then(() => { finished = true; }, () => { finished = true; });
      try {
        await aggregateReady;
        assert.equal(isolation, 'RepeatableRead', '预算读取必须使用可重复读');
        assert.equal(budgetSeen, true, '预算行必须经由同一读取事务');
        await instance.query(database,
          "UPDATE budgets SET amount_minor = 20000, version = version + 1 "
          + "WHERE user_id = ? AND period = 'week' AND start_on = '2025-09-01'", [users[0].id]);
        await instance.query(database,
          'INSERT INTO ledger_entries (id, user_id, amount_minor, direction, occurred_on, version, created_at, updated_at) '
          + "VALUES (?, ?, 500, 'expense', '2025-09-03', 1, NOW(3), NOW(3))", [ledgerId(), users[0].id]);
        assert.equal(finished, false, '两项更新提交时聚合必须仍在执行');
        release();
        const first = (await pending).body.data;
        // 首次读取必须是旧的完整快照：预算与支出都不包含刚提交的更新。
        assert.deepEqual(first.budget, { amount: '100.00', version: 1 });
        assert.equal(first.progress.spent, '10.00');
      } finally {
        clearTimeout(timer);
        release();
        reads.$transaction = transaction;
        await pending.catch(() => {});
      }
      const second = (await get(snapshot).expect(200)).body.data;
      assert.deepEqual(second.budget, { amount: '200.00', version: 2 });
      assert.equal(second.progress.spent, '15.00');
    });

    await check('预算进度：仅收入不计入支出，正预算的剩余与比例为满额', async () => {
      await put({ ...incomeCycle, amount: '500.00', expectedVersion: 0 }).expect(200);
      await spend('999.00', '2025-11-05', 'income');
      assert.deepEqual(await progressOf(incomeCycle),
        { spent: '0.00', remaining: '500.00', ratioBps: 0, overBudget: false });
      const [sum] = await instance.query(database,
        `SELECT CAST(SUM(amount_minor) AS CHAR) AS total FROM ledger_entries
         WHERE user_id = ? AND direction = 'expense'
           AND occurred_on >= '2025-11-03' AND occurred_on < '2025-11-10'`, [users[0].id]);
      assert.equal(sum.total, null);
    });

    await check('预算进度：多笔合计超过单笔上限与 JS 安全整数仍逐分精确', async () => {
      const bulkCycle = { period: 'week', start: '2025-10-06' };
      await put({ ...bulkCycle, amount: '9999999999.99', expectedVersion: 0 }).expect(200);
      const each = 999_999_999_999n;
      // 奇数笔：9100 × N 是偶数，超过 2^53 后仍可被 Number 精确表示，
      // 中途误转浮点也能通过；9009 笔的合计是奇数，浮点一定丢精度。
      const count = 9009;
      const occurredOn = new Date('2025-10-08T00:00:00.000Z');
      await prisma.ledgerEntry.createMany({ data: Array.from({ length: count }, () => ({
        id: ledgerId(), userId: users[0].id, amountMinor: each, direction: 'expense',
        categoryId: null, occurredOn, version: 1, createdAt: new Date(), updatedAt: new Date(),
      })) });
      const expected = each * BigInt(count);
      assert.ok(expected > BigInt(Number.MAX_SAFE_INTEGER));
      assert.deepEqual(await progressOf(bulkCycle), {
        spent: '90089999999909.91', remaining: '-90079999999909.92', ratioBps: 1000000, overBudget: true,
      });
      const [sum] = await instance.query(database,
        `SELECT CAST(SUM(amount_minor) AS CHAR) AS total FROM ledger_entries
         WHERE user_id = ? AND direction = 'expense'
           AND occurred_on >= '2025-10-06' AND occurred_on < '2025-10-13'`, [users[0].id]);
      assert.equal(sum.total, expected.toString());
    });

    // #175：清除预算（D-13）。删除预算行而不是写成 0；保留操作证据；版本单调递增。
    const clearedCycle = { period: 'week', start: '2026-09-07' };
    const clearedMonth = { period: 'month', start: '2026-09-01' };
    await check('预算清除：删除预算行后读取为未设置而非 0 元，后续支出不触发超支', async () => {
      await put({ ...clearedCycle, amount: '10.00', expectedVersion: 0 }).expect(200);
      await spend('3.00', '2026-09-08');
      assert.deepEqual((await get(clearedCycle).expect(200)).body.data.progress,
        { spent: '3.00', remaining: '7.00', ratioBps: 3000, overBudget: false });
      const cleared = await remove(clearedCycle, 1);
      assert.equal(cleared.status, 200);
      assert.equal(cleared.headers['cache-control'], 'no-store');
      assert.deepEqual(cleared.body.data, { period: 'week', start: clearedCycle.start, end: '2026-09-14', budget: null });
      // 真正删除了预算行，而不是写成了 0 元预算。
      assert.equal(await prisma.budget.count({ where: lookup(clearedCycle) }), 0);
      assert.deepEqual((await get(clearedCycle).expect(200)).body.data, {
        period: 'week', start: clearedCycle.start, end: '2026-09-14', budget: null,
        progress: { spent: '3.00', remaining: null, ratioBps: null, overBudget: false },
      });
      // 清除后再记支出：仍是未设置状态，没有 0 元预算带来的超支。
      await spend('5.00', '2026-09-09');
      assert.deepEqual((await get(clearedCycle).expect(200)).body.data.progress,
        { spent: '8.00', remaining: null, ratioBps: null, overBudget: false });
      // 操作证据保留：delete 记录指向该周期，回执为空；同键同语义重放仍返回首次结果。
      const evidence = await prisma.budgetOperation.findMany({ where: lookup(clearedCycle) });
      assert.equal(evidence.length, 2);
      const deleteRow = evidence.find((row) => row.operation === 'delete');
      assert.ok(deleteRow);
      assert.equal(deleteRow.receiptAmountMinor, null);
      assert.equal(deleteRow.receiptExpiresAt, null);
    });

    await check('预算清除：幂等重放不删后来设置的预算，同键异语义与旧 PUT 键冲突', async () => {
      const key = ledgerKey();
      await put({ ...clearedMonth, amount: '50.00', expectedVersion: 0 }).expect(200);
      const first = await remove(clearedMonth, 1, key).expect(200);
      assert.deepEqual(first.body.data.budget, null);
      const replay = await remove(clearedMonth, 1, key).expect(200);
      assert.deepEqual(replay.body, first.body);
      assert.equal(await prisma.budget.count({ where: lookup(clearedMonth) }), 0);
      // 重新设置后，旧删除键重放不得删掉新预算。
      const reset = await put({ ...clearedMonth, amount: '60.00', expectedVersion: 0 }).expect(200);
      assert.deepEqual(reset.body.data.budget, { amount: '60.00', version: 2 });
      assert.deepEqual((await remove(clearedMonth, 1, key).expect(200)).body, first.body);
      assert.deepEqual((await get(clearedMonth).expect(200)).body.data.budget, { amount: '60.00', version: 2 });
      // 同键异语义：换版本或此前用于 PUT 都冲突。
      assert.equal((await remove(clearedMonth, 2, key).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      const putKey = ledgerKey();
      await put({ ...clearedCycle, amount: '1.00', expectedVersion: 0 }, putKey).expect(200);
      assert.equal((await remove(clearedCycle, 2, putKey).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual((await get(clearedCycle).expect(200)).body.data.budget, { amount: '1.00', version: 2 });
      // 新键清除未设置的周期返回 404；版本过期返回 409 且预算保留。
      assert.equal((await remove({ period: 'week', start: '2026-09-21' }, 1).expect(404)).body.error.code, 'NOT_FOUND');
      assert.equal((await remove(clearedMonth, 1).expect(409)).body.error.code, 'BUDGET_VERSION_CONFLICT');
      assert.deepEqual((await get(clearedMonth).expect(200)).body.data.budget, { amount: '60.00', version: 2 });
    });

    await check('预算回退：旧服务重建 v1 后拒绝旧版本写入，保留原键重放和修复后的正常写入', async () => {
      for (const clearedVersion of [1, 2]) {
        const cycle = { period: 'month', start: `2028-0${clearedVersion}-01` };
        const selector = lookup(cycle);
        const deleteKey = ledgerKey();
        for (let expectedVersion = 0; expectedVersion < clearedVersion; expectedVersion++) {
          await put({ ...cycle, amount: '10', expectedVersion }).expect(200);
        }
        const cleared = await remove(cycle, clearedVersion, deleteKey).expect(200);
        // 模拟旧服务按 expectedVersion + 1 写入预算和回执，不指定 operation。
        await prisma.$transaction(async (tx) => {
          await tx.budget.create({ data: { ...selector, amountMinor: 9500n, version: 1 } });
          await tx.budgetOperation.create({ data: {
            ...selector, version: 1, source: 'api', createdAt: new Date(),
            keyHash: randomBytes(32).toString('hex'), fingerprint: randomBytes(32).toString('hex'),
            receiptAmountMinor: 9500n, receiptExpiresAt: new Date(Date.now() + 86400000),
          } });
        });
        const count = () => prisma.budgetOperation.count({ where: selector });
        const before = await count();
        assert.deepEqual((await remove(cycle, clearedVersion, deleteKey).expect(200)).body, cleared.body);
        const update = await put({ ...cycle, amount: '12', expectedVersion: 1 }).expect(409);
        const deletion = await remove(cycle, 1, ledgerKey(), tokens[0], peer).expect(409);
        for (const response of [update, deletion]) assert.equal(response.body.error.code, 'BUDGET_VERSION_CONFLICT');
        assert.deepEqual((await get(cycle).expect(200)).body.data.budget, { amount: '95.00', version: 1 });
        assert.equal(await count(), before);

        // 模拟停写核对后仅抬升版本，不改变金额；重新读取后可以正常修改和清除。
        const version = clearedVersion + 1;
        await prisma.budget.update({ where: { userId_period_startOn: selector }, data: { version } });
        const updated = await put({ ...cycle, amount: '96', expectedVersion: version }).expect(200);
        assert.deepEqual(updated.body.data.budget, { amount: '96.00', version: version + 1 });
        await remove(cycle, version + 1).expect(200);
      }
    });

    await check('预算清除：跨实例并发删除仅一方成功，与更新竞争不互相覆盖', async () => {
      const race = { period: 'week', start: '2026-09-14' };
      await put({ ...race, amount: '20.00', expectedVersion: 0 }).expect(200);
      const results = await Promise.all([remove(race, 1), remove(race, 1, ledgerKey(), tokens[0], peer)]);
      assert.deepEqual(results.map((res) => res.status).sort(), [200, 404]);
      assert.equal(await prisma.budget.count({ where: lookup(race) }), 0);
      assert.equal(await prisma.budgetOperation.count({ where: { ...lookup(race), operation: 'delete' } }), 1);
      // 删除与更新竞争：基于同一版本，只有一方成功；失败方拿到版本冲突或未找到，不产生部分结果。
      const conflict = { period: 'week', start: '2026-09-21' };
      await put({ ...conflict, amount: '30.00', expectedVersion: 0 }).expect(200);
      const [updated, removed] = await Promise.all([
        put({ ...conflict, amount: '31.00', expectedVersion: 1 }),
        remove(conflict, 1, ledgerKey(), tokens[0], peer),
      ]);
      const statuses = [updated.status, removed.status].sort();
      assert.deepEqual(statuses, [200, 409]);
      const loser = updated.status === 409 ? updated : removed;
      assert.ok(['BUDGET_VERSION_CONFLICT', 'NOT_FOUND'].includes(loser.body.error.code));
      if (updated.status === 200) {
        assert.deepEqual((await get(conflict).expect(200)).body.data.budget, { amount: '31.00', version: 2 });
      } else {
        assert.equal(await prisma.budget.count({ where: lookup(conflict) }), 0);
      }
    });

    await check('预算清除：证据写入失败整体回滚，保留原键重试；版本在清除后重新设置时单调递增', async () => {
      const rollback = { period: 'week', start: '2026-09-28' };
      const key = ledgerKey();
      await put({ ...rollback, amount: '40.00', expectedVersion: 0 }).expect(200);
      await instance.query(database, `CREATE TRIGGER budget_delete_fixture_fail BEFORE INSERT ON budget_operations
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic delete audit failure'`);
      try {
        assert.equal((await remove(rollback, 1, key).expect(503)).body.error.code, 'SERVICE_UNAVAILABLE');
        assert.deepEqual((await get(rollback).expect(200)).body.data.budget, { amount: '40.00', version: 1 });
        assert.equal(await prisma.budgetOperation.count({ where: { ...lookup(rollback), operation: 'delete' } }), 0);
      } finally { await instance.query(database, 'DROP TRIGGER budget_delete_fixture_fail'); }
      assert.deepEqual((await remove(rollback, 1, key).expect(200)).body.data.budget, null);
      assert.equal(await prisma.budget.count({ where: lookup(rollback) }), 0);
      // 清除后重新设置：版本沿历史最大版本继续递增，而不是重新从 1 开始。
      const recreated = await put({ ...rollback, amount: '45.00', expectedVersion: 0 }).expect(200);
      assert.deepEqual(recreated.body.data.budget, { amount: '45.00', version: 2 });
      // 旧设备拿着已清除的 v1 不能更新或清除新预算。
      assert.equal((await put({ ...rollback, amount: '1.00', expectedVersion: 1 }).expect(409)).body.error.code,
        'BUDGET_VERSION_CONFLICT');
      assert.equal((await remove(rollback, 1).expect(409)).body.error.code, 'BUDGET_VERSION_CONFLICT');
      assert.deepEqual((await get(rollback).expect(200)).body.data.budget, { amount: '45.00', version: 2 });
      // 回执清理任务不误删删除证据。
      await app.get(BudgetCleanupService).cleanExpiredReceipts(new Date(Date.now() + 48 * 3600000));
      const deleteRows = await prisma.budgetOperation.findMany({ where: { ...lookup(rollback), operation: 'delete' } });
      assert.equal(deleteRows.length, 1);
      assert.equal(deleteRows[0].fingerprint.length, 64);
    });

    await check('预算清除：另一账号与未授权会话不能清除或读取他人预算', async () => {
      const other = { period: 'week', start: '2026-10-05' };
      await put({ ...other, amount: '70.00', expectedVersion: 0 }).expect(200);
      // 另一个账号以自己的版本清除同一周期：看不到也不影响第一个账号的预算。
      assert.equal((await remove(other, 1, ledgerKey(), tokens[1]).expect(404)).body.error.code, 'NOT_FOUND');
      assert.deepEqual((await get(other).expect(200)).body.data.budget, { amount: '70.00', version: 1 });
      // 撤销会话后不能清除或读取，也不能重放。
      const current = app.get(PrismaService);
      await current.authSession.updateMany({ where: { userId: users[0].id }, data: { revokedAt: new Date() } });
      await remove(other, 1).expect(401);
      await get(other).expect(401);
      const login = await request(app.getHttpServer()).post('/auth/login')
        .set('Idempotency-Key', ledgerKey()).send({ account: users[0].account, password }).expect(200);
      tokens[0] = login.body.data.token;
      assert.deepEqual((await get(other).expect(200)).body.data.budget, { amount: '70.00', version: 1 });
    });

    await check('预算授权：禁用账号或撤销会话不能读取预算或重放旧成功回执', async () => {
      const current = app.get(PrismaService);
      await current.user.update({ where: { id: users[0].id }, data: { enabled: false } });
      await get().expect(401);
      await put(unknownInput, unknownKey).expect(401);
      await current.user.update({ where: { id: users[0].id }, data: { enabled: true } });
      await current.authSession.updateMany({ where: { userId: users[0].id }, data: { revokedAt: new Date() } });
      await get().expect(401);
      await put(unknownInput, unknownKey).expect(401);
    });
  } finally {
    await legacy?.close();
    await peer?.close();
    await app?.close();
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
