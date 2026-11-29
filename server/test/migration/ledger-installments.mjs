import 'reflect-metadata';
import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerId as id, ledgerKey as key } from './ledger-fixture.mjs';

const migrationName = '20261122100000_ledger_installments';
const operation = 'create_ledger_installment';

function migrateEnv(instance, database) {
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  return env;
}

export async function installmentMigrationChecks({ root, base, instance, check }) {
  await check('分期带数据升级、DDL 中断保留账目、停止和重建重放', async () => {
    const source = resolve(root, 'prisma/migrations');
    const scratch = await mkdtemp(join(base, '.work-installments-'));
    try {
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      const migrations = join(scratch, 'migrations');
      await mkdir(migrations);
      for (const name of await readdir(source)) {
        if (name < migrationName || name === 'migration_lock.toml') {
          await cp(join(source, name), join(migrations, name), { recursive: true });
        }
      }
      const database = await instance.createDatabase();
      const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env: migrateEnv(instance, database) });
      const userId = id(), entryId = id(), now = '2026-11-01 00:00:00.000';
      const insertEntry = (entry) => instance.query(database,
        'INSERT INTO ledger_entries(id,user_id,amount_minor,direction,occurred_on,created_at,updated_at) VALUES (?,?,500,\'expense\',\'2026-11-01\',?,?)',
        [entry, userId, now, now]);
      const seed = async () => {
        await instance.query(database, 'INSERT INTO users(id,account,password_hash,created_at) VALUES (?, ?, ?, ?)',
          [userId, 'installment_history', 'fixture', now]);
        await insertEntry(entryId);
      };
      assert.equal((await run()).code, 0);
      await seed();
      const snapshot = () => instance.query(database, 'SELECT * FROM ledger_entries WHERE id = ?', [entryId]);
      const before = await snapshot();
      await mkdir(join(migrations, migrationName));
      const destination = join(migrations, migrationName, 'migration.sql');
      const sql = await readFile(join(source, migrationName, 'migration.sql'), 'utf8');
      const firstBoundary = sql.indexOf(';') + 1;
      await writeFile(destination, sql.slice(0, firstBoundary) + '\nINVALID_INSTALLMENT_DDL;\n' + sql.slice(firstBoundary));
      assert.match((await run()).output, /Prisma=P3018/);
      assert.deepEqual(await snapshot(), before);
      const failed = (await instance.query(database,
        'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [migrationName]))[0];
      assert.equal(failed.finished_at, null);
      assert.equal(failed.rolled_back_at, null);
      await assertFailedHistoryBlocksDeploy(instance, database, run);
      const tables = await instance.query(database,
        "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME LIKE 'ledger_installment_%'", [database]);
      assert.deepEqual(tables.map(row => row.name), ['ledger_installment_batches']);
      await instance.rebuild(database);
      await rm(join(migrations, migrationName), { recursive: true });
      // 重建库不释放命名锁：上一次失败部署的会话退出后再部署旧历史。
      await waitForMigrationLocks(instance, database);
      assert.equal((await run()).code, 0);
      await seed();
      await mkdir(join(migrations, migrationName));
      await writeFile(destination, sql);
      assert.equal((await run()).code, 0);
      assert.deepEqual(await snapshot(), before);
      await insertEntry(id());
      assert.equal((await run()).code, 0);
      assert.equal((await instance.query(database, 'SELECT id FROM ledger_entries')).length, 2);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
}

export async function installmentChecks({ root, instance, check }) {
  const load = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { LEDGER_CAPABILITY } = await load('ledger/ledger-capability.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { PasswordHasher } = await load('auth/password-hasher.js');
  const { SessionService } = await load('auth/session.service.js');
  const { PrismaLedgerStore } = await load('ledger/prisma-ledger.store.js');
  const { planInstallment, legacyInstallmentPlan } = await load('ledger/installment.js');
  const { digestIdempotencyKey, fingerprintInstallment } = await load('ledger/ledger-idempotency.js');
  const database = await instance.createDatabase();
  const deployed = await migrate({ root, env: migrateEnv(instance, database) });
  assert.equal(deployed.code, 0, deployed.output);
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(vars.map(name => [name, process.env[name]]));
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const gates = { mutationsEnabled: true, installmentsEnabled: true };
  const apps = [];
  try {
    process.env.NODE_ENV = 'test';
    process.env.PORT = '3001';
    process.env.DATABASE_URL = await instance.runtimeUrl(database);
    process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database,
      "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
    const open = async () => {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(AUTH_CONFIG).useValue(config).overrideProvider(LEDGER_CAPABILITY).useValue(gates).compile();
      const app = module.createNestApplication();
      apps.push(app); app.useLogger(false); configureApp(app); await app.init();
      return app;
    };
    const app = await open(), peer = await open();
    const prisma = app.get(PrismaService);
    const userId = id(), otherId = id(), otherCategory = id();
    const password = 'installments fixture password';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    await prisma.user.createMany({ data: [
      { id: userId, account: 'installments_a', passwordHash },
      { id: otherId, account: 'installments_b', passwordHash },
    ] });
    await prisma.category.create({ data: { id: otherCategory, userId: otherId, name: '他人分类', icon: 'other', direction: 'expense' } });
    const http = request(app.getHttpServer());
    const login = async account => {
      const result = await http.post('/auth/login').set('Idempotency-Key', key()).send({ account, password }).expect(200);
      return `Bearer ${result.body.data.token}`;
    };
    const bearer = await login('installments_a');
    const other = await login('installments_b');
    const body = { totalAmount: '100.00', periodCount: 7, firstOccurredOn: '2027-01-31', note: '笔记本' };
    const path = '/ledger/installments';
    const post = (requestKey, payload = body, client = http) =>
      client.post(path).set('Authorization', bearer).set('Idempotency-Key', requestKey).send(payload);
    const counts = () => Promise.all([
      prisma.ledgerInstallmentBatch.count(), prisma.ledgerInstallmentPeriod.count(), prisma.ledgerEntry.count(),
      prisma.ledgerAudit.count(), prisma.ledgerRequest.count({ where: { operation } }),
    ]);
    await check('分期门禁、鉴权、原始 JSON、他人分类的拒绝均不写账', async () => {
      await http.post(path).send(body).expect(401);
      const probe = key();
      for (const flag of ['installmentsEnabled', 'mutationsEnabled']) {
        gates[flag] = false;
        const closed = await post(probe, { ...body, periodCount: 1, merchant: null }).expect(503);
        assert.equal(closed.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
        gates[flag] = true;
      }
      const opened = await post(probe, { ...body, periodCount: 1 }).expect(400);
      assert.equal(opened.body.error.code, 'INVALID_REQUEST');
      await http.post(path).set('Authorization', bearer).set('Idempotency-Key', probe).set('Content-Type', 'application/json')
        .send('{"periodCount":2,"periodCount":3,"totalAmount":"100","firstOccurredOn":"2027-01-31"}').expect(400);
      const unauthorizedCategory = await post(probe, { ...body, categoryId: otherCategory }).expect(400);
      assert.equal(unauthorizedCategory.body.error.code, 'CATEGORY_UNAVAILABLE');
      assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
    });
    await check('分期在批次、账目、关联、追溯或回执写入失败时完整回滚', async () => {
      const requestKey = key();
      for (const [table, event] of [
        ['ledger_installment_batches', 'INSERT'], ['ledger_entries', 'INSERT'], ['ledger_installment_periods', 'INSERT'],
        ['ledger_audits', 'INSERT'], ['ledger_requests', 'UPDATE'],
      ]) {
        await instance.query(database, `CREATE TRIGGER reject_installment BEFORE ${event} ON ${table}
          FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture write interrupted'`);
        try {
          await post(requestKey).expect(503);
          assert.deepEqual(await counts(), [0, 0, 0, 0, 0], table);
        } finally {
          await instance.query(database, 'DROP TRIGGER reject_installment');
        }
      }
      const results = await Promise.all([
        post(requestKey), post(requestKey, { ...body, totalAmount: '100' }, request(peer.getHttpServer())),
      ]);
      for (const result of results) assert.equal(result.status, 201, JSON.stringify(result.body));
      const first = results[0].body.data;
      assert.deepEqual(results[1].body.data, first);
      assert.deepEqual(await counts(), [1, 7, 7, 7, 1]);
      assert.deepEqual(first.entries.slice(0, 3).map(row => [row.occurredOn, row.amount]),
        [['2027-01-31', '14.32'], ['2027-02-01', '14.28'], ['2027-03-01', '14.28']]);
      const receipt = await prisma.ledgerRequest.findFirstOrThrow({ where: { operation } });
      assert.equal(receipt.result, null);
      assert.equal(receipt.entryId, null);
      const batch = await prisma.ledgerInstallmentBatch.findUniqueOrThrow({ where: { requestId: receipt.id } });
      assert.equal(batch.userId, userId);
      assert.equal(batch.periodCount, 7);
      assert.equal(batch.algorithmVersion, 2);
      assert.deepEqual(Object.keys(batch).sort(), ['algorithmVersion', 'createdAt', 'id', 'periodCount', 'requestId', 'userId']);
      const addPeriod = (user, periodIndex, originalEntryId) => prisma.ledgerInstallmentPeriod.create({ data: {
        batchId: batch.id, userId: user, periodIndex, periodCount: 7, originalEntryId,
      } });
      await assert.rejects(addPeriod(userId, 1, id()));
      await assert.rejects(addPeriod(userId, 8, id()));
      await assert.rejects(prisma.ledgerInstallmentPeriod.update({
        where: { batchId_periodIndex: { batchId: batch.id, periodIndex: 1 } },
        data: { userId: otherId },
      }));

      const january = await http.get('/ledger/entries?from=2027-01-01&to=2027-02-01').set('Authorization', bearer).expect(200);
      assert.equal(january.body.data.totals.expense, '14.32');
      assert.equal(january.body.data.totalCount, 1);
      assert.deepEqual(january.body.data.items[0].installment, first.entries[0].installment);
      const all = await http.get('/ledger/entries').set('Authorization', bearer).expect(200);
      assert.equal(all.body.data.totals.expense, '100.00');
      const entry = first.entries[0], url = `/ledger/entries/${entry.id}`;
      await http.get(url).set('Authorization', other).expect(404);
      await http.get(url).set('Authorization', bearer).expect(200).expect(response => {
        assert.deepEqual(response.body.data.installment, entry.installment);
      });
      await http.patch(url).set('Authorization', bearer).set('Idempotency-Key', requestKey)
        .send({ version: 1, amount: '15.00' }).expect(200);
      let response = await post(requestKey).expect(409);
      assert.equal(response.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      response = await post(requestKey, { ...body, note: 'different' }).expect(409);
      assert.equal(response.body.error.code, 'IDEMPOTENCY_CONFLICT');
      for (const period of first.entries) {
        await http.delete(`/ledger/entries/${period.id}`).set('Authorization', bearer)
          .set('Idempotency-Key', key()).set('X-Ledger-Version', period.id === entry.id ? '2' : '1').expect(200);
      }
      assert.equal(await prisma.ledgerTombstone.count({ where: { userId } }), 7);
      assert.deepEqual(await counts(), [1, 7, 0, 15, 1]);
      response = await post(requestKey).expect(409);
      assert.equal(response.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
    });
    await check('新版服务保留 v1 已提交批次的日期和原键结果', async () => {
      const originalKey = key();
      const legacy = legacyInstallmentPlan(planInstallment(body));
      const identity = await app.get(SessionService).authenticate(bearer.slice(7));
      const oldResult = await app.get(PrismaLedgerStore).createInstallment(identity, {
        keyDigest: digestIdempotencyKey(originalKey), fingerprint: fingerprintInstallment(legacy),
        plan: legacy, now: new Date(),
      });
      const replay = await post(originalKey, body, request(peer.getHttpServer())).expect(201);
      assert.deepEqual(replay.body.data, oldResult);
      assert.equal(replay.body.data.entries[1].occurredOn, '2027-02-28');
      assert.deepEqual(await counts(), [2, 14, 7, 22, 2]);
      const conflict = await post(originalKey, { ...body, firstOccurredOn: '2027-01-30' }).expect(409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    });
  } finally {
    await Promise.all(apps.map(app => app.close()));
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
