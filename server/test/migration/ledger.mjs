import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

export { ledgerMigrationChecks } from './ledger-migration.mjs';

export async function ledgerChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LedgerRuntime } = await code('ledger/ledger.service.js');
  const { SessionService } = await code('auth/session.service.js');
  const { normalizeCreateEntry } = await code('ledger/create-entry.dto.js');
  const { digestIdempotencyKey, fingerprintCreateEntry, CREATE_ENTRY_OPERATION } = await code('ledger/ledger-idempotency.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(vars.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database,
    "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const logs = [];
  const logger = { log() {}, warn(value) { logs.push(String(value)); }, error(value) { logs.push(String(value)); }, debug() {}, verbose() {} };
  let app, prisma;
  let ledgerNow = Date.now();
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(LedgerRuntime).useValue({ now: () => new Date(ledgerNow), id }).compile();
    app = module.createNestApplication(); app.useLogger(logger); configureApp(app); await app.init();
    prisma = app.get(PrismaService);
    const hash = await app.get(PasswordHasher).hash('ledger fixture password');
    const users = [
      { id: id(), account: 'ledger_user_a', passwordHash: hash },
      { id: id(), account: 'ledger_user_b', passwordHash: hash },
    ];
    await prisma.user.createMany({ data: users });
    const categories = [
      { id: id(), userId: users[0].id, name: '餐饮', icon: 'food', direction: 'expense' },
      { id: id(), userId: users[0].id, name: '工资', icon: 'salary', direction: 'income' },
      { id: id(), userId: users[1].id, name: '他人餐饮', icon: 'food', direction: 'expense' },
    ];
    await prisma.category.createMany({ data: categories });
    const login = async (account) => {
      const response = await request(app.getHttpServer()).post('/auth/login')
        .set('Idempotency-Key', key()).send({ account, password: 'ledger fixture password' });
      assert.equal(response.status, 200); return response.body.data.token;
    };
    let tokenA = await login(users[0].account);
    const tokenB = await login(users[1].account);
    const input = (changes = {}) => ({ amount: '12.30', direction: 'expense', categoryId: categories[0].id,
      occurredOn: '2026-11-03', note: '午餐', ...changes });
    const post = (token, body = input(), requestKey = key()) => request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(body);
    const counts = async () => ({ entries: await prisma.ledgerEntry.count(), requests: await prisma.ledgerRequest.count(),
      audits: await prisma.ledgerAudit.count() });
    const childRequest = (requests, timezone = 'UTC') => {
      const child = fork(resolve(root, 'test/migration/ledger-child.mjs'), [], { cwd: root,
        env: { ...process.env, TZ: timezone, LEDGER_TEST_KEY: config.keys.get('v1').toString('base64url') },
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 20000 });
      return new Promise((resolveResult, reject) => {
        let result;
        child.on('message', (message) => {
          if (message?.ready) child.send({ token: tokenA, requests }, (error) => { if (error) child.kill(); });
          else result = message;
        });
        child.once('error', () => reject(new Error('记账子进程启动失败')));
        child.once('exit', (code) => {
          if (code !== 0 || !result) reject(new Error(`记账子进程失败或超时（code=${code}）`));
          else { assert.equal(result.pid, child.pid); assert.notEqual(result.pid, process.pid); resolveResult(result); }
        });
      });
    };

    await check('真实 MySQL 手工记账、规范金额日期、用户与分类隔离', async () => {
      const created = await post(tokenA); assert.equal(created.status, 201);
      assert.equal(created.body.data.amount, '12.30'); assert.equal(created.body.data.occurredOn, '2026-11-03');
      assert.deepEqual(await counts(), { entries: 1, requests: 1, audits: 1 });
      for (const categoryId of [categories[2].id, id()]) {
        const rejected = await post(tokenA, input({ categoryId }));
        assert.equal(rejected.status, 400); assert.equal(rejected.body.error.code, 'CATEGORY_UNAVAILABLE');
      }
      const mismatch = await post(tokenA, input({ categoryId: categories[1].id }));
      assert.equal(mismatch.status, 400); assert.equal(mismatch.body.error.code, 'CATEGORY_UNAVAILABLE');
      assert.equal((await post(tokenB, input({ categoryId: categories[2].id }))).status, 201);
      const boundaries = [
        input({ amount: '0.01', categoryId: null, occurredOn: '1000-01-01', note: null }),
        input({ amount: '9999999999.99', categoryId: null, occurredOn: '9999-12-31', note: '' }),
      ];
      for (const body of boundaries) {
        const response = await post(tokenA, body); assert.equal(response.status, 201);
        assert.equal(response.body.data.occurredOn, body.occurredOn);
        const row = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: response.body.data.id } });
        assert.equal(row.occurredOn.toISOString().slice(0, 10), body.occurredOn);
      }
      const stored = await prisma.ledgerEntry.findMany({ where: { userId: users[0].id }, orderBy: { amountMinor: 'asc' } });
      assert.equal(stored[0].amountMinor, 1n); assert.equal(stored.at(-1).amountMinor, 999999999999n);
    });

    await check('真实 MySQL 同键重放、异载荷冲突及跨用户隔离', async () => {
      const shared = key(), before = await counts();
      const first = await post(tokenA, input({ amount: '12.3' }), shared);
      const replay = await post(tokenA, input({ amount: '12.30' }), shared);
      assert.equal(first.status, 201); assert.deepEqual(replay.body, first.body);
      const conflict = await post(tokenA, input({ amount: '12.31' }), shared);
      assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal((await post(tokenB, input({ categoryId: categories[2].id }), shared)).status, 201);
      const after = await counts();
      assert.equal(after.entries, before.entries + 2); assert.equal(after.requests, before.requests + 2);
      assert.ok(!JSON.stringify(await prisma.ledgerRequest.findMany()).includes(shared));
    });

    await check('真实 MySQL 快速记账跨午夜、并发、断网重试及回滚保持安全', async () => {
      const originalNow = ledgerNow, quick = { amount: '8.80', direction: 'expense' };
      try {
        const shared = key(), before = await counts();
        ledgerNow = Date.parse('2026-11-03T15:59:59.999Z');
        const first = await post(tokenA, quick, shared);
        assert.equal(first.status, 201); assert.equal(first.body.data.occurredOn, '2026-11-03');
        assert.equal(first.body.data.categoryId, null); assert.equal(first.body.data.note, null);
        ledgerNow = Date.parse('2026-11-03T16:00:00.000Z');
        const replay = await post(tokenA, quick, shared);
        assert.equal(replay.status, 201); assert.deepEqual(replay.body, first.body);
        const afterFirst = await counts();
        assert.deepEqual(afterFirst, { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
        const conflict = await post(tokenA, { ...quick, amount: '8.81' }, shared);
        assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
        const invalidCategory = await post(tokenA, { ...quick, categoryId: id() });
        assert.equal(invalidCategory.status, 400); assert.equal(invalidCategory.body.error.code, 'CATEGORY_UNAVAILABLE');
        assert.deepEqual(await counts(), afterFirst);

        const receipt = await prisma.ledgerRequest.findFirstOrThrow({ where: { entryId: first.body.data.id } });
        await prisma.ledgerRequest.update({ where: { id: receipt.id }, data: { result: null } });
        const rebuilt = await post(tokenA, quick, shared);
        assert.equal(rebuilt.status, 201); assert.deepEqual(rebuilt.body, first.body);
        assert.deepEqual(await counts(), afterFirst);
        await instance.query(database, 'UPDATE ledger_entries SET occurred_on=? WHERE id=?',
          ['2026-11-05', first.body.data.id]);
        const changedDate = await post(tokenA, quick, shared);
        assert.equal(changedDate.status, 409);
        assert.equal(changedDate.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
        assert.deepEqual(await counts(), afterFirst);

        const concurrentKey = key(), beforeConcurrent = await counts();
        const concurrent = await Promise.all(Array.from({ length: 8 }, () => post(tokenA, quick, concurrentKey)));
        assert.ok(concurrent.every((response) => response.status === 201 || response.status === 409));
        const confirmed = await post(tokenA, quick, concurrentKey); assert.equal(confirmed.status, 201);
        const afterConcurrent = await counts();
        assert.deepEqual(afterConcurrent, {
          entries: beforeConcurrent.entries + 1,
          requests: beforeConcurrent.requests + 1,
          audits: beforeConcurrent.audits + 1,
        });

        const rollbackKey = key(), beforeRollback = await counts();
        await instance.query(database, `CREATE TRIGGER quick_ledger_audit_failure BEFORE INSERT ON ledger_audits FOR EACH ROW
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private quick ledger failure'`);
        try {
          const failed = await post(tokenA, { amount: '6.66', direction: 'income' }, rollbackKey);
          assert.equal(failed.status, 503); assert.equal(failed.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
          assert.deepEqual(await counts(), beforeRollback);
        } finally { await instance.query(database, 'DROP TRIGGER quick_ledger_audit_failure'); }
        const retried = await post(tokenA, { amount: '6.66', direction: 'income' }, rollbackKey);
        assert.equal(retried.status, 201);

        const originalTransaction = prisma.$transaction.bind(prisma), lostKey = key(), beforeLost = await counts();
        let loseAcknowledgement = true;
        prisma.$transaction = async (...args) => {
          const value = await originalTransaction(...args);
          if (loseAcknowledgement && value?.amount === '7.77' && value?.categoryId === null) {
            loseAcknowledgement = false;
            throw new Error('synthetic private lost quick acknowledgement');
          }
          return value;
        };
        let unknown;
        try {
          ledgerNow = Date.parse('2026-11-04T15:59:59.999Z');
          unknown = await post(tokenA, { amount: '7.77', direction: 'expense' }, lostKey);
        } finally { prisma.$transaction = originalTransaction; }
        assert.equal(unknown.status, 503); assert.equal(unknown.body.error.code, 'LEDGER_RESULT_UNKNOWN');
        ledgerNow = Date.parse('2026-11-04T16:00:00.000Z');
        const recovered = await post(tokenA, { amount: '7.77', direction: 'expense' }, lostKey);
        assert.equal(recovered.status, 201); assert.equal(recovered.body.data.occurredOn, '2026-11-04');
        const afterLost = await counts();
        assert.deepEqual(afterLost, { entries: beforeLost.entries + 1, requests: beforeLost.requests + 1, audits: beforeLost.audits + 1 });
      } finally { ledgerNow = originalNow; }
    });

    await check('真实 MySQL 并发同键只创建一个账目、追溯和持久结果', async () => {
      const shared = key(), before = await counts();
      const responses = await Promise.all(Array.from({ length: 8 }, () => post(tokenA, input({ note: '并发记账' }), shared)));
      assert.ok(responses.every((response) => response.status === 201 || response.status === 409));
      const successes = responses.filter((response) => response.status === 201);
      assert.ok(successes.length >= 1);
      for (const response of successes) assert.deepEqual(response.body, successes[0].body);
      const confirmed = await post(tokenA, input({ note: '并发记账' }), shared); assert.equal(confirmed.status, 201);
      assert.deepEqual(confirmed.body, successes[0].body);
      const after = await counts();
      assert.deepEqual(after, { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
    });

    await check('追溯或幂等结果失败使账目整体回滚，原键可重试', async () => {
      for (const [trigger, table, timing] of [
        ['ledger_audit_failure', 'ledger_audits', 'BEFORE INSERT'],
        ['ledger_receipt_failure', 'ledger_requests', 'BEFORE UPDATE'],
      ]) {
        const requestKey = key(), before = await counts();
        await instance.query(database, `CREATE TRIGGER ${trigger} ${timing} ON ${table} FOR EACH ROW
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private ledger failure'`);
        try {
          const failed = await post(tokenA, input({ note: trigger }), requestKey);
          assert.equal(failed.status, 503); assert.equal(failed.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
          assert.deepEqual(await counts(), before);
        } finally { await instance.query(database, `DROP TRIGGER ${trigger}`); }
        assert.equal((await post(tokenA, input({ note: trigger }), requestKey)).status, 201);
      }
      assert.ok(!logs.join('\n').includes('synthetic private'));
    });

    await check('提交后响应丢失以原身份、原键和原载荷确认，不重复入账', async () => {
      const original = prisma.$transaction.bind(prisma), requestKey = key(), before = await counts();
      prisma.$transaction = async (...args) => {
        const value = await original(...args);
        if (value?.note === '提交结果未知') throw new Error('synthetic private lost ledger acknowledgement');
        return value;
      };
      let failed;
      try { failed = await post(tokenA, input({ note: '提交结果未知' }), requestKey); }
      finally { prisma.$transaction = original; }
      assert.equal(failed.status, 503);
      assert.equal(failed.body.error.code, 'LEDGER_RESULT_UNKNOWN');
      const afterCommit = await counts();
      assert.deepEqual(afterCommit, { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
      const replay = await post(tokenA, input({ note: '提交结果未知' }), requestKey); assert.equal(replay.status, 201);
      assert.deepEqual(await counts(), afterCommit);
      const rebuildKey = key(), rebuildInput = input();
      const firstRebuild = await post(tokenA, rebuildInput, rebuildKey); assert.equal(firstRebuild.status, 201);
      const rebuildReceipt = await prisma.ledgerRequest.findFirst({ where: { entryId: firstRebuild.body.data.id } });
      assert.ok(rebuildReceipt?.entryId);
      await prisma.ledgerRequest.update({ where: { id: rebuildReceipt.id }, data: { result: null } });
      const rebuiltResult = await post(tokenA, rebuildInput, rebuildKey); assert.equal(rebuiltResult.status, 201);
      assert.deepEqual(rebuiltResult.body, firstRebuild.body);
      assert.equal((await post(tokenA, input({ note: 'different-after-rebuild' }), rebuildKey)).status, 409);
    });

    await check('记账原始 JSON、备注与查询参数非法时账目/请求/审计均无变化', async () => {
      const before = await counts();
      const raw = [
        '{"amount":"1.00","am\\u006funt":"2.00","direction":"expense","occurredOn":"2026-11-03"}',
        '{"amount":"1.00","direction":"expense","occurredOn":"2026-11-03","constructor":"forged"}',
        '{"amount":', '[]', 'null',
      ];
      for (const text of raw) {
        const response = await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokenA}`)
          .set('Idempotency-Key', key()).set('Content-Type', 'application/json').send(text);
        assert.equal(response.status, 400); assert.equal(response.body.error.code, 'INVALID_REQUEST');
      }
      for (const body of [input({ note: 123 }), input({ categoryId: 'invalid' }), input({ userId: users[1].id })]) {
        const response = await post(tokenA, body); assert.equal(response.status, 400); assert.equal(response.body.error.code, 'INVALID_REQUEST');
      }
      for (const parameter of ['ownerId', 'userId', 'role', 'securityVersion']) {
        const response = await request(app.getHttpServer()).post(`/ledger/entries?${parameter}=forged`)
          .set('Authorization', `Bearer ${tokenA}`).set('Idempotency-Key', key()).send(input());
        assert.equal(response.status, 400); assert.equal(response.body.error.code, 'INVALID_REQUEST');
      }
      assert.deepEqual(await counts(), before);
    });

    await check('超过 24 小时清理回执后仅原样账目可重建，编辑/时间变化/缺审计不得伪造首次结果', async () => {
      const now = ledgerNow;
      try {
        ledgerNow = now - 2 * 86400000;
        for (const scenario of ['unchanged', 'amount', 'version', 'updatedAt', 'missingAudit']) {
          const requestKey = key(), body = input({ note: scenario });
          const first = await post(tokenA, body, requestKey); assert.equal(first.status, 201);
          const entryId = first.body.data.id;
          if (scenario === 'amount') await prisma.ledgerEntry.update({ where: { id: entryId }, data: { amountMinor: 9900n } });
          if (scenario === 'version') await prisma.ledgerEntry.update({ where: { id: entryId }, data: { version: 2 } });
          if (scenario === 'updatedAt') await prisma.ledgerEntry.update({ where: { id: entryId }, data: { updatedAt: new Date(now) } });
          if (scenario === 'missingAudit') await prisma.ledgerAudit.deleteMany({ where: { entryId } });
          await instance.query(database, 'UPDATE ledger_requests SET result=NULL WHERE entry_id=?', [entryId]);
          ledgerNow = now;
          const before = await counts(), replay = await post(tokenA, body, requestKey);
          if (scenario === 'unchanged') { assert.equal(replay.status, 201); assert.deepEqual(replay.body, first.body); }
          else { assert.equal(replay.status, 409); assert.equal(replay.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'); }
          const conflict = await post(tokenA, input({ note: scenario, amount: '99.99' }), requestKey);
          assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
          assert.deepEqual(await counts(), before);
          ledgerNow = now - 2 * 86400000;
        }
      } finally { ledgerNow = now; }
    });

    await check('分类校验后并发删除/改方向受共享锁与复合外键保护，无半完成账目', async () => {
      for (const mutation of ['delete', 'direction']) {
        const category = await prisma.category.create({ data: { id: id(), userId: users[0].id, name: `竞态${mutation}`, icon: 'food', direction: 'expense' } });
        const original = prisma.$transaction.bind(prisma);
        let reached, release;
        const atCreate = new Promise((resolve) => { reached = resolve; });
        const resume = new Promise((resolve) => { release = resolve; });
        prisma.$transaction = (work, options) => original((tx) => work(new Proxy(tx, {
          get(target, property) {
            if (property !== 'ledgerEntry') return Reflect.get(target, property);
            return new Proxy(target.ledgerEntry, { get(delegate, method) {
              if (method !== 'create') return Reflect.get(delegate, method);
              return async (args) => { reached(); await resume; return delegate.create(args); };
            } });
          },
        })), options);
        const before = await counts();
        const responsePromise = post(tokenA, input({ categoryId: category.id }), key()).then((response) => response);
        let timer;
        try {
          await Promise.race([atCreate, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未到达真实分类校验后插入点')), 4000); })]);
          clearTimeout(timer);
          const writer = original(async (tx) => mutation === 'delete'
            ? tx.category.delete({ where: { id: category.id } })
            : tx.category.update({ where: { id: category.id }, data: { direction: 'income' } }))
            .then(() => ({ succeeded: true }), (error) => ({ succeeded: false, code: error.code }));
          let waiting = false;
          const deadline = Date.now() + 2000;
          while (Date.now() < deadline) {
            const rows = await instance.query(database, 'SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits');
            if (Number(rows[0].n) > 0) { waiting = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(waiting, '分类写入必须真实等待共享锁');
          release();
          const response = await responsePromise; assert.equal(response.status, 201);
          const outcome = await writer; assert.equal(outcome.succeeded, false); assert.equal(outcome.code, 'P2003');
          assert.deepEqual(await counts(), { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
          assert.equal((await prisma.category.findUniqueOrThrow({ where: { id: category.id } })).direction, 'expense');
        } finally { clearTimeout(timer); release(); prisma.$transaction = original; await responsePromise; }
      }
    });

    await check('独立进程/多实例同键并发及重启重放仍只产生一个结果', async () => {
      const shared = key(), body = input({ note: '多实例' }), before = await counts();
      const results = await Promise.all([childRequest([{ key: shared, input: body }]), childRequest([{ key: shared, input: body }])]);
      assert.notEqual(results[0].pid, results[1].pid);
      assert.equal(results[0].responses[0].status, 201); assert.equal(results[1].responses[0].status, 201);
      assert.deepEqual(results[0].responses[0].body, results[1].responses[0].body);
      const restarted = await childRequest([{ key: shared, input: body }, { key: shared, input: { ...body, amount: '99.00' } }]);
      assert.deepEqual(restarted.responses[0].body, results[0].responses[0].body);
      assert.equal(restarted.responses[1].status, 409); assert.equal(restarted.responses[1].body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual(await counts(), { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
    });

    await check('进程时区与数据库会话时区跨午夜不改变上下界、闰日与跨年业务日', async () => {
      const dates = ['1000-01-01', '2000-02-29', '2026-12-31', '2027-01-01', '9999-12-31'];
      try {
        for (const [timezone, databaseZone] of [['Pacific/Kiritimati', '-08:00'], ['America/Los_Angeles', '+14:00']]) {
          await instance.query(database, `SET GLOBAL time_zone = '${databaseZone}'`);
          const result = await childRequest(dates.map((occurredOn) => ({ key: key(), input: input({ categoryId: null, occurredOn }) })), timezone);
          assert.equal(result.zone, databaseZone);
          for (const [index, response] of result.responses.entries()) {
            assert.equal(response.status, 201); assert.equal(response.body.data.occurredOn, dates[index]);
            const row = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: response.body.data.id } });
            assert.equal(row.occurredOn.toISOString().slice(0, 10), dates[index]);
          }
        }
      } finally { await instance.query(database, "SET GLOBAL time_zone = '+00:00'"); }
    });

    await check('提交成功但确认丢失，离线超过 24 小时清理回执，再由新进程安全确认', async () => {
      const original = prisma.$transaction.bind(prisma), requestKey = key(), body = input({ note: '离线未知结果' });
      const before = await counts(), now = ledgerNow;
      let committed;
      ledgerNow = now - 2 * 86400000;
      prisma.$transaction = async (...args) => {
        const result = await original(...args);
        if (result?.note === body.note) { committed = result; throw new Error('synthetic lost acknowledgement'); }
        return result;
      };
      try {
        const unknown = await post(tokenA, body, requestKey);
        assert.equal(unknown.status, 503); assert.equal(unknown.body.error.code, 'LEDGER_RESULT_UNKNOWN');
      } finally { prisma.$transaction = original; ledgerNow = now; }
      assert.ok(committed?.id);
      await instance.query(database, 'UPDATE ledger_requests SET result=NULL WHERE entry_id=?', [committed.id]);
      const confirmed = await childRequest([{ key: requestKey, input: body }]);
      assert.equal(confirmed.responses[0].status, 201); assert.deepEqual(confirmed.responses[0].body, { data: committed });
      assert.deepEqual(await counts(), { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
    });

    await check('持久 pending 状态返回处理中，过期租约原子接管，同键异载荷仍冲突', async () => {
      const requestKey = key(), body = input({ note: '持久处理中' }), requestId = id();
      await prisma.ledgerRequest.create({ data: { id: requestId, userId: users[0].id, operation: CREATE_ENTRY_OPERATION,
        keyHash: digestIdempotencyKey(requestKey), fingerprint: fingerprintCreateEntry(normalizeCreateEntry(body)), ownerToken: id(),
        leaseUntil: new Date(ledgerNow + 30000), createdAt: new Date(ledgerNow) } });
      const before = await counts();
      const pending = await post(tokenA, body, requestKey); assert.equal(pending.status, 409);
      assert.equal(pending.body.error.code, 'REQUEST_IN_PROGRESS');
      const conflict = await post(tokenA, { ...body, amount: '99.00' }, requestKey); assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT'); assert.deepEqual(await counts(), before);
      await prisma.ledgerRequest.update({ where: { id: requestId }, data: { leaseUntil: new Date(ledgerNow - 1) } });
      const created = await post(tokenA, body, requestKey); assert.equal(created.status, 201);
      assert.deepEqual((await post(tokenA, body, requestKey)).body, created.body);
      assert.deepEqual(await counts(), { entries: before.entries + 1, requests: before.requests, audits: before.audits + 1 });
    });

    await check('真实会话在 Guard 后撤销、过期和账号禁用均不能写账，事务无残留', async () => {
      const sessions = app.get(SessionService), original = sessions.authorizeWrite.bind(sessions), before = await counts();
      sessions.authorizeWrite = async (tx, identity) => { await sessions.logout(tokenA); return original(tx, identity); };
      try { assert.equal((await post(tokenA)).status, 401); }
      finally { sessions.authorizeWrite = original; }
      assert.deepEqual(await counts(), before);
      tokenA = await login(users[0].account);
      await prisma.authSession.updateMany({ where: { userId: users[1].id }, data: { expiresAt: new Date(0) } });
      assert.equal((await post(tokenB, input({ categoryId: categories[2].id }))).status, 401);
      const activeB = await login(users[1].account);
      await prisma.user.update({ where: { id: users[1].id }, data: { enabled: false, securityVersion: { increment: 1 } } });
      assert.equal((await post(activeB, input({ categoryId: categories[2].id }))).status, 401);
      assert.deepEqual(await counts(), before);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
