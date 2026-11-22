import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { statisticsChecks } from './statistics.mjs';
import { categoryShareChecks } from './category-share.mjs';
import { reportExportChecks } from './reports.mjs';
import { calendarChecks } from './calendar.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

/** Real sessions, SQL aggregation and two independent connections; no ORM/database mocks. */
export async function ledgerQueryChecks({ root, instance, check, record = () => {} }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js'), { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js'), { PrismaService } = await code('prisma/prisma.service.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { APP_CONFIG } = await code('config/env.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'DB_SOCKET_TIMEOUT_MS'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  // Exercise the production timeout setting without letting the test's control socket idle for 30s.
  process.env.DB_SOCKET_TIMEOUT_MS = '1500';
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let app;
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
    const prisma = app.get(PrismaService), password = 'query fixture password';
    const hash = await app.get(PasswordHasher).hash(password);
    const users = Array.from({ length: 4 }, (_, index) => ({ id: id(), account: `query_${index}_${id().slice(0, 8)}`, passwordHash: hash }));
    await prisma.user.createMany({ data: users });
    const tokens = [];
    for (const user of users) {
      const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account: user.account, password });
      assert.equal(login.status, 200); tokens.push(login.body.data.token);
    }
    const categories = [
      { id: id(), userId: users[0].id, name: '餐饮', icon: 'food', direction: 'expense' },
      { id: id(), userId: users[0].id, name: '工资', icon: 'salary', direction: 'income' },
      { id: id(), userId: users[1].id, name: '他人餐饮', icon: 'food', direction: 'expense' },
    ];
    await prisma.category.createMany({ data: categories });
    const samples = [
      ['1000.00', 'income', '2026-12-01', categories[1].id],
      ['12.30', 'expense', '2026-12-31', categories[0].id],
      ['7.70', 'expense', '2026-12-31', categories[0].id],
      ['5.00', 'expense', '2026-12-15', null],
      ['0.01', 'expense', '2027-01-01', categories[0].id],
      ['0.01', 'income', '1000-01-01', null],
      ['9999999999.99', 'expense', '9999-12-31', null],
      ['20.00', 'expense', '2026-11-30', null],
      ['3.00', 'expense', '2024-02-29', null],
    ];
    const entries = [];
    for (const [amount, direction, occurredOn, categoryId] of samples) {
      const response = await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', key()).send({ amount, direction, occurredOn, categoryId, note: '查询测试夹具' });
      assert.equal(response.status, 201);
      // List and detail include installment metadata, even for ordinary entries.
      entries.push({ ...response.body.data, installment: null });
    }
    const other = await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[1]}`)
      .set('Idempotency-Key', key()).send({ amount: '500.00', direction: 'expense', occurredOn: '2026-12-31', categoryId: categories[2].id });
    assert.equal(other.status, 201);
    const http = (suffix = '', token = tokens[0]) => request(app.getHttpServer()).get(`/ledger/entries${suffix}`).set('Authorization', `Bearer ${token}`);
    const range = 'from=2026-12-01&to=2027-01-01';
    const totals = { income: '1000.00', expense: '25.00', balance: '975.00' };
    let firstCursor;

    await check('账单查询：真实会话下本人详情与他人/不存在账单统一 404', async () => {
      const detail = await http(`/${entries[1].id}`).expect(200);
      assert.deepEqual(detail.body.data, entries[1]); assert.equal(detail.headers['cache-control'], 'no-store');
      assert.equal(detail.body.data.userId, undefined);
      const foreign = await http(`/${other.body.data.id}`).expect(404), missing = await http(`/${id()}`).expect(404);
      assert.deepEqual(foreign.body, missing.body); assert.equal(foreign.body.error.code, 'NOT_FOUND');
      record('detail', detail.body);
    });
    await check('账单查询：跨年半开范围、同日稳定排序与多页全量合计', async () => {
      const receipts = await prisma.ledgerRequest.count(), audits = await prisma.ledgerAudit.count();
      const first = await http(`?${range}&limit=2`).expect(200); firstCursor = first.body.data.nextCursor;
      assert.deepEqual(first.body.data.totals, totals); assert.equal(first.body.data.items.length, 2); assert.ok(firstCursor);
      const second = await http(`?${range}&limit=2&cursor=${firstCursor}`).expect(200);
      assert.deepEqual(second.body.data.totals, totals); assert.equal(second.body.data.nextCursor, null);
      const expected = entries.slice(0, 4).toSorted((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.id.localeCompare(a.id));
      assert.deepEqual([...first.body.data.items, ...second.body.data.items], expected);
      assert.equal(await prisma.ledgerRequest.count(), receipts); assert.equal(await prisma.ledgerAudit.count(), audits);
      record('firstPage', first.body); record('secondPage', second.body);
    });
    await check('账单查询：组合分类/方向/未分类与空集合精确零', async () => {
      const food = await http(`?${range}&direction=expense&categoryId=${categories[0].id}`).expect(200);
      assert.deepEqual(food.body.data.totals, { income: '0.00', expense: '20.00', balance: '-20.00' });
      assert.equal(food.body.data.items.length, 2);
      assert.equal(food.body.data.totalCount, 2);
      const uncategorized = await http(`?${range}&categoryId=uncategorized`).expect(200);
      assert.deepEqual(uncategorized.body.data.items, [entries[3]]);
      assert.equal(uncategorized.body.data.totalCount, 1);
      assert.deepEqual(uncategorized.body.data.totals, { income: '0.00', expense: '5.00', balance: '-5.00' });
      for (const [suffix, token] of [[`?${range}&categoryId=${categories[2].id}`, tokens[0]], [`?${range}&categoryId=${id()}`, tokens[0]],
        [`?${range}&direction=income&categoryId=${categories[0].id}`, tokens[0]], ['', tokens[2]]]) {
        const empty = await http(suffix, token).expect(200);
        assert.deepEqual(empty.body.data, { items: [], nextCursor: null, totalCount: 0,
          totals: { income: '0.00', expense: '0.00', balance: '0.00' } });
      }
      record('categoryFilter', food.body); record('uncategorized', uncategorized.body);
    });
    await check('账单查询：日期上下限、闰日、跨年与不依赖进程时区', async () => {
      const previousZone = process.env.TZ;
      try {
        for (const zone of ['UTC', 'Asia/Shanghai', 'America/Los_Angeles']) {
          process.env.TZ = zone;
          const maximum = await http('?from=9999-12-01').expect(200); assert.deepEqual(maximum.body.data.items, [entries[6]]);
          const minimum = await http('?from=1000-01-01&to=1000-01-02').expect(200); assert.deepEqual(minimum.body.data.items, [entries[5]]);
          const leap = await http('?from=2024-02-29&to=2024-03-01').expect(200); assert.deepEqual(leap.body.data.items, [entries[8]]);
          const nextYear = await http('?from=2027-01-01&to=2027-01-02').expect(200); assert.deepEqual(nextYear.body.data.items, [entries[4]]);
        }
      } finally { if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone; }
    });
    await check('账单查询：伪造归属、歧义参数、跨用户/跨筛选/篡改游标均拒绝', async () => {
      for (const suffix of ['?userId=victim', '?ownerId=victim', '?__proto__=x', '?limit=0', '?limit=2&limit=3',
        '?from=2026-02-29', '?from=2027-01-01&to=2026-01-01', '?to=10000-01-01',
        `?${range}&cursor=${firstCursor.slice(0, -1)}${firstCursor.endsWith('0') ? '1' : '0'}`,
        `?${range}&direction=expense&cursor=${firstCursor}`]) await http(suffix).expect(400);
      await http(`?${range}&cursor=${firstCursor}`, tokens[1]).expect(400);
      await http().send({ ownerId: users[1].id }).expect(400);
      await http().set('Content-Type', 'text/plain').send('ownerId=victim').expect(400);
      await request(app.getHttpServer()).get('/ledger/entries').expect(401);
    });
    for (const [month, primaryFirst] of [['01', true], ['02', false]]) {
      await check(`账单查询：同日主样本 ID 较${primaryFirst ? '大' : '小'}时，翻页间插入不会重复或漏掉原账单`, async () => {
        const fixtureId = (rank) => (month + rank).padStart(32, '0');
        const latestId = fixtureId('1'), higherId = fixtureId('3'), lowerId = fixtureId('2'), oldestId = fixtureId('4');
        const [primaryId, peerId] = primaryFirst ? [higherId, lowerId] : [lowerId, higherId];
        const now = new Date();
        await prisma.ledgerEntry.createMany({
          data: [[latestId, '03'], [primaryId, '02'], [peerId, '02'], [oldestId, '01']].map(([entryId, day]) => ({
            id: entryId, userId: users[2].id, amountMinor: 100n, direction: 'expense',
            occurredOn: new Date(`2027-${month}-${day}T00:00:00Z`), createdAt: now, updatedAt: now,
          })),
        });
        const page = `?from=2027-${month}-01&to=2027-${month}-05&limit=2`;
        const first = await http(page, tokens[2]).expect(200);
        assert.deepEqual(first.body.data.items.map((entry) => entry.id), [latestId, higherId]);
        assert.ok(first.body.data.nextCursor);

        const inserted = await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[2]}`)
          .set('Idempotency-Key', key()).send({ amount: '2.00', direction: 'expense', occurredOn: `2027-${month}-04` }).expect(201);
        const next = await http(`${page}&cursor=${first.body.data.nextCursor}`, tokens[2]).expect(200);
        assert.deepEqual(next.body.data.items.map((entry) => entry.id), [lowerId, oldestId]);
        assert.equal(next.body.data.nextCursor, null);

        const fresh = await http(page, tokens[2]).expect(200);
        assert.deepEqual(fresh.body.data.items.map((entry) => entry.id), [inserted.body.data.id, latestId]);
      });
    }
    await check('账单查询：列表和合计共享真实 REPEATABLE READ 快照，下一请求看到并发更新', async () => {
      const original = prisma.$transaction.bind(prisma);
      let committed = false;
      prisma.$transaction = (work, options) => original(async (tx) => work(new Proxy(tx, { get(target, property) {
        if (property !== '$queryRaw') return Reflect.get(target, property);
        return async (...args) => {
          const result = await target.$queryRaw(...args);
          if (!committed && args[0]?.sql?.includes('ORDER BY e.occurred_on DESC')) {
            await instance.query(database, 'UPDATE ledger_entries SET amount_minor = amount_minor + 100 WHERE id = ?', [entries[1].id]);
            committed = true;
          }
          return result;
        };
      } })), options);
      let snapshot;
      try { snapshot = await http(`?${range}`).expect(200); }
      finally { prisma.$transaction = original; }
      assert.equal(committed, true); assert.deepEqual(snapshot.body.data.totals, totals);
      assert.equal(snapshot.body.data.items.find((entry) => entry.id === entries[1].id).amount, '12.30');
      const fresh = await http(`?${range}`).expect(200);
      assert.deepEqual(fresh.body.data.totals, { income: '1000.00', expense: '26.00', balance: '974.00' });
      assert.equal(fresh.body.data.items.find((entry) => entry.id === entries[1].id).amount, '13.30');
      record('snapshot', snapshot.body); record('afterConcurrentUpdate', fresh.body);
    });
    await check('账单查询：SQL 合计超过 JS 安全整数仍保留最后一分', async () => {
      const now = new Date();
      for (let start = 0; start < 10000; start += 500) {
        await prisma.ledgerEntry.createMany({ data: Array.from({ length: 500 }, () => ({ id: id(), userId: users[3].id,
          amountMinor: 999999999999n, direction: 'expense', occurredOn: new Date('2026-12-31T00:00:00Z'), createdAt: now, updatedAt: now })) });
      }
      await prisma.ledgerEntry.create({ data: { id: id(), userId: users[3].id, amountMinor: 1n, direction: 'expense',
        occurredOn: new Date('2026-12-31T00:00:00Z'), createdAt: now, updatedAt: now } });
      const page = await http(`?${range}&limit=1`, tokens[3]).expect(200);
      assert.equal(page.body.data.items.length, 1); assert.ok(page.body.data.nextCursor);
      assert.deepEqual(page.body.data.totals, { income: '0.00', expense: '99999999999900.01', balance: '-99999999999900.01' });
      record('precision', page.body);
    });
    await check('账单查询：真实数据库 SQL 失败返回 503，恢复后可重新查询', async () => {
      await instance.query(database, 'RENAME TABLE ledger_entries TO ledger_entries_query_failure');
      try {
        const failure = await http(`?${range}`).expect(503);
        assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE'); assert.equal(failure.body.data, undefined);
        record('databaseFailure', failure.body);
      } finally { await instance.query(database, 'RENAME TABLE ledger_entries_query_failure TO ledger_entries'); }
      await http(`?${range}`).expect(200);
    });
    await statisticsChecks({ app, prisma, instance, database, tokens, users, entries, check,
      socketTimeoutMs: app.get(APP_CONFIG).db.socketTimeoutMs });
    await categoryShareChecks({ app, prisma, instance, database, users, password, check });
    await reportExportChecks({ app, prisma, instance, database, users, password, check });
    await calendarChecks({ app, prisma, instance, database, password, passwordHash: hash, precisionToken: tokens[3], check,
      socketTimeoutMs: app.get(APP_CONFIG).db.socketTimeoutMs });
    await check('账单查询：真实会话撤销后无法查询原账单', async () => {
      await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${tokens[0]}`).expect(200);
      await http(`?${range}`).expect(401); await http(`/${entries[0].id}`).expect(401);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
