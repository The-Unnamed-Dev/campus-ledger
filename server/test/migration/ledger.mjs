import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

export async function ledgerMigrationChecks({ root, base, instance, check }) {
  await check('记账迁移部分 DDL 失败后停止、识别状态并恢复重放', async () => {
    const source = resolve(root, 'prisma/migrations');
    const names = (await readdir(source, { withFileTypes: true }))
      .filter((row) => row.isDirectory()).map((row) => row.name).sort();
    const name = names.find((value) => value.endsWith('_ledger_foundation'));
    assert.ok(name);
    const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
    const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
    assert.ok(statements.length >= 4);
    const scratch = await mkdtemp(join(base, '.work-ledger-migration-'));
    const database = await instance.createDatabase();
    const userId = id(), categoryId = id();
    try {
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      await mkdir(join(scratch, 'migrations'));
      for (const previous of names.filter((value) => value < name)) {
        await cp(join(source, previous), join(scratch, 'migrations', previous), { recursive: true });
      }
      await cp(join(source, 'migration_lock.toml'), join(scratch, 'migrations/migration_lock.toml'));
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
      delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
      const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
      assert.equal((await run()).code, 0);
      const seed = async () => {
        await instance.query(database, 'INSERT INTO users(id,account,password_hash) VALUES (?,?,?)',
          [userId, 'ledger_migration_fixture', 'artificial-old-password-hash']);
        await instance.query(database,
          "INSERT INTO categories(id,user_id,name,icon,direction,updated_at) VALUES (?,?,'迁移分类','food','expense',NOW(3))",
          [categoryId, userId]);
      };
      await seed();
      const before = JSON.stringify({
        users: await instance.query(database, 'SELECT * FROM users'),
        categories: await instance.query(database, 'SELECT * FROM categories'),
      });
      await mkdir(join(scratch, 'migrations', name));
      const file = join(scratch, 'migrations', name, 'migration.sql');
      await writeFile(file, statements.slice(0, 3).join(';\n') +
        ';\nINVALID_LEDGER_MIGRATION;\n' + statements.slice(3).join(';\n') + ';\n', 'utf8');
      const failed = await run(); assert.notEqual(failed.code, 0);
      for (const table of ['ledger_entries', 'ledger_requests', 'ledger_audits']) {
        assert.equal((await instance.query(database, `SHOW TABLES LIKE '${table}'`)).length, 1);
      }
      assert.equal(JSON.stringify({
        users: await instance.query(database, 'SELECT * FROM users'),
        categories: await instance.query(database, 'SELECT * FROM categories'),
      }), before);
      const history = (await instance.query(database,
        'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]))[0];
      assert.equal(history.finished_at, null); assert.equal(history.rolled_back_at, null);
      const blindRetry = await run(); assert.notEqual(blindRetry.code, 0); assert.ok(blindRetry.output.includes('P3009'));

      await instance.rebuild(database);
      await rm(join(scratch, 'migrations', name), { recursive: true });
      assert.equal((await run()).code, 0); await seed();
      await mkdir(join(scratch, 'migrations', name)); await writeFile(file, sql, 'utf8');
      const followup = names.find((value) => value.endsWith('_ledger_fk_no_cascade'));
      assert.ok(followup);
      await cp(join(source, followup), join(scratch, 'migrations', followup), { recursive: true });
      assert.equal((await run()).code, 0);
      await instance.query(database, `INSERT INTO ledger_entries
        (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
        VALUES (?,?,1,'expense',?,'2026-11-03',NOW(3),NOW(3))`, [id(), userId, categoryId]);
      await assert.rejects(instance.query(database, `INSERT INTO ledger_entries
        (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
        VALUES (?,?,1,'income',?,'2026-11-03',NOW(3),NOW(3))`, [id(), userId, categoryId]));
      await assert.rejects(instance.query(database,
        `UPDATE categories SET direction='income' WHERE id=?`, [categoryId]));
      await assert.rejects(instance.query(database,
        `UPDATE users SET id=? WHERE id=?`, [id(), userId]));
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base));
      assert.ok(basename(scratch).startsWith('.work-ledger-migration-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

export async function ledgerChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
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
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config).compile();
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
    const tokenA = await login(users[0].account), tokenB = await login(users[1].account);
    const input = (changes = {}) => ({ amount: '12.30', direction: 'expense', categoryId: categories[0].id,
      occurredOn: '2026-11-03', note: '午餐', ...changes });
    const post = (token, body = input(), requestKey = key()) => request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(body);
    const counts = async () => ({ entries: await prisma.ledgerEntry.count(), requests: await prisma.ledgerRequest.count(),
      audits: await prisma.ledgerAudit.count() });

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
      for (const body of boundaries) assert.equal((await post(tokenA, body)).status, 201);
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
          assert.equal(failed.status, 503); assert.deepEqual(await counts(), before);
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
      const afterCommit = await counts();
      assert.deepEqual(afterCommit, { entries: before.entries + 1, requests: before.requests + 1, audits: before.audits + 1 });
      const replay = await post(tokenA, input({ note: '提交结果未知' }), requestKey); assert.equal(replay.status, 201);
      assert.deepEqual(await counts(), afterCommit);
      const rebuildKey = key(), rebuildInput = input();
      const firstRebuild = await post(tokenA, rebuildInput, rebuildKey); assert.equal(firstRebuild.status, 201);
      const rebuildReceipt = await prisma.ledgerRequest.findFirst({ orderBy: { createdAt: 'desc' } });
      assert.ok(rebuildReceipt?.entryId);
      await prisma.ledgerRequest.update({ where: { id: rebuildReceipt.id }, data: { result: null } });
      const rebuiltResult = await post(tokenA, rebuildInput, rebuildKey); assert.equal(rebuiltResult.status, 201);
      assert.deepEqual(rebuiltResult.body, firstRebuild.body);
      assert.equal((await post(tokenA, input({ note: 'different-after-rebuild' }), rebuildKey)).status, 409);
      return;
      /*
      const rebuilt = await post(tokenA, input({ note: '鎻愪氦缁撴灉鏈煡' }), requestKey);
      */
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
