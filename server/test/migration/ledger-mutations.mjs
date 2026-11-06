import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import mariadb from 'mariadb';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

export async function ledgerMutationsChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LedgerRuntime } = await code('ledger/ledger.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(vars.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3002'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database,
    "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const logs = [];
  const logger = { log() {}, warn(value) { logs.push(String(value)); }, error(value) { logs.push(String(value)); }, debug() {}, verbose() {} };
  let app, prisma, peer;
  let ledgerNow = Date.now();
  // Each call builds an independent Nest application with its own connection pool, so two
  // of them on one database behave like two service instances behind a load balancer.
  const openApp = async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(LedgerRuntime).useValue({ now: () => new Date(ledgerNow), id })
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    const instanceApp = module.createNestApplication(); instanceApp.useLogger(logger); configureApp(instanceApp);
    await instanceApp.init(); return instanceApp;
  };
  try {
    app = await openApp();
    prisma = app.get(PrismaService);
    const hash = await app.get(PasswordHasher).hash('mutations fixture password');
    const users = [
      { id: id(), account: 'mutations_user_a', passwordHash: hash },
      { id: id(), account: 'mutations_user_b', passwordHash: hash },
    ];
    await prisma.user.createMany({ data: users });
    const categories = [
      { id: id(), userId: users[0].id, name: '餐饮', icon: 'food', direction: 'expense' },
      { id: id(), userId: users[0].id, name: '工资', icon: 'salary', direction: 'income' },
    ];
    await prisma.category.createMany({ data: categories });
    const login = async (account) => {
      const response = await request(app.getHttpServer()).post('/auth/login')
        .set('Idempotency-Key', key()).send({ account, password: 'mutations fixture password' });
      assert.equal(response.status, 200); return response.body.data.token;
    };
    const tokenA = await login(users[0].account);
    const tokenB = await login(users[1].account);
    const baseEntry = () => ({ amount: '22.00', direction: 'expense', categoryId: categories[0].id, occurredOn: '2026-11-03', note: '测试' });
    const post = (token, body, requestKey = key()) => request(app.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(body);
    const patch = (token, entryId, body, requestKey = key()) => request(app.getHttpServer()).patch(`/ledger/entries/${entryId}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(body);
    const del = (token, entryId, version, requestKey = key()) => request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).set('X-Ledger-Version', String(version));
    const deleteReceipt = (userId, entryId) => instance.query(database, `SELECT r.id, r.result
      FROM ledger_requests r JOIN ledger_tombstones t ON t.id = r.tombstone_id AND t.user_id = r.user_id
      WHERE r.operation = 'delete_ledger_entry' AND r.user_id = ? AND t.original_entry_id = ?`, [userId, entryId]);
    const counts = async () => ({
      entries: await prisma.ledgerEntry.count(),
      tombstones: await prisma.ledgerTombstone.count(),
      requests: await prisma.ledgerRequest.count(),
      audits: await prisma.ledgerAudit.count(),
    });

    await check('真实 MySQL 编辑账目、OCC 冲突、商户与分类清空', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const before = await counts();
      // Successful edit: change amount and merchant
      const edited = await patch(tokenA, entryId, { version: 1, amount: '33.00', merchant: '校内食堂' });
      assert.equal(edited.status, 200);
      assert.equal(edited.body.data.amount, '33.00');
      assert.equal(edited.body.data.merchant, '校内食堂');
      assert.equal(edited.body.data.version, 2);
      assert.deepEqual(await counts(), { ...before, requests: before.requests + 1, audits: before.audits + 1 });
      // OCC conflict: stale version
      const conflict = await patch(tokenA, entryId, { version: 1, amount: '44.00' });
      assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'LEDGER_VERSION_CONFLICT');
      // Clear merchant and categoryId
      const cleared = await patch(tokenA, entryId, { version: 2, merchant: null, categoryId: null });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.data.merchant, null);
      assert.equal(cleared.body.data.categoryId, null);
      assert.equal(cleared.body.data.version, 3);
      // Cross-user: user B cannot edit user A's entry
      const forbidden = await patch(tokenB, entryId, { version: 3, amount: '1.00' });
      assert.equal(forbidden.status, 404); assert.equal(forbidden.body.error.code, 'NOT_FOUND');
    });

    await check('真实 MySQL 删除账目、墓碑创建与跨用户隔离', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const before = await counts();
      // Cross-user delete blocked
      const forbidden = await del(tokenB, entryId, 1);
      assert.equal(forbidden.status, 404); assert.equal(forbidden.body.error.code, 'NOT_FOUND');
      // Successful delete
      const deleted = await del(tokenA, entryId, 1);
      assert.equal(deleted.status, 200);
      assert.equal(deleted.body.data.id, entryId); assert.equal(deleted.body.data.deleted, true);
      assert.deepEqual(await counts(), { ...before, entries: before.entries - 1, tombstones: before.tombstones + 1,
        requests: before.requests + 1, audits: before.audits + 1 });
      // Verify tombstone carries original entry ID
      const tombstone = await prisma.ledgerTombstone.findFirst({ orderBy: { deletedAt: 'desc' } });
      assert.equal(tombstone?.originalEntryId, entryId);
      // Entry gone, delete again returns NOT_FOUND
      const gone = await del(tokenA, entryId, 1, key());
      assert.equal(gone.status, 404); assert.equal(gone.body.error.code, 'NOT_FOUND');
    });

    await check('真实 MySQL 编辑幂等重放、载荷冲突及跨用户隔离', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const editKey = key(), editBody = { version: 1, amount: '55.00' };
      const first = await patch(tokenA, entryId, editBody, editKey);
      assert.equal(first.status, 200);
      const replay = await patch(tokenA, entryId, editBody, editKey);
      assert.equal(replay.status, 200); assert.deepEqual(replay.body, first.body);
      // Different payload → conflict
      const conflict = await patch(tokenA, entryId, { ...editBody, amount: '56.00' }, editKey);
      assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    });

    await check('真实 MySQL 删除幂等重放及清理后重建', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const deleteKey = key();
      const first = await del(tokenA, entryId, 1, deleteKey);
      assert.equal(first.status, 200); assert.equal(first.body.data.id, entryId);
      // Replay returns same result
      const replay = await del(tokenA, entryId, 1, deleteKey);
      assert.equal(replay.status, 200); assert.deepEqual(replay.body, first.body);
      // Locate exactly this delete's receipt: delete domain, this user, tombstone of this entry.
      const target = await deleteReceipt(users[0].id, entryId);
      assert.equal(target.length, 1, 'exactly one delete receipt must belong to this entry');
      assert.notEqual(target[0].result, null);
      await instance.query(database, 'UPDATE ledger_requests SET result = NULL WHERE id = ?', [target[0].id]);
      assert.equal((await deleteReceipt(users[0].id, entryId))[0].result, null, 'the targeted receipt must be empty');
      const before = await counts();
      // Replay after cleanup reconstructs from the tombstone, not from a stored receipt.
      const rebuilt = await del(tokenA, entryId, 1, deleteKey);
      assert.equal(rebuilt.status, 200); assert.deepEqual(rebuilt.body, first.body);
      assert.deepEqual(await counts(), before);
      const other = await del(tokenA, entryId, 2, deleteKey);
      assert.equal(other.status, 409); assert.equal(other.body.error.code, 'IDEMPOTENCY_CONFLICT');
    });

    await check('真实 MySQL 编辑清理后按 §7.2.8 重建：同款账目可重建，后续改动不可重建', async () => {
      const now = ledgerNow;
      try {
        const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
        const entryId = created.body.data.id;
        const editKey = key(), editBody = { version: 1, amount: '77.00' };
        const first = await patch(tokenA, entryId, editBody, editKey);
        assert.equal(first.status, 200); assert.equal(first.body.data.version, 2);
        // Null out receipt (simulate cleanup, preserve resultVersion)
        const req = await prisma.ledgerRequest.findFirst({ where: { entryId, operation: 'edit_ledger_entry' } });
        assert.ok(req?.resultVersion === 2, `resultVersion should be 2, got ${req?.resultVersion}`);
        await prisma.ledgerRequest.update({ where: { id: req.id }, data: { result: null } });
        // Replay — entry still at version 2 → reconstructs
        ledgerNow = now;
        const rebuilt = await patch(tokenA, entryId, editBody, editKey);
        assert.equal(rebuilt.status, 200); assert.deepEqual(rebuilt.body.data, first.body.data);
        // Further edit to version 3
        await patch(tokenA, entryId, { version: 2, amount: '88.00' });
        // Now replay the v1→v2 edit — entry is at v3, reconstruction fails
        const unavailable = await patch(tokenA, entryId, editBody, editKey);
        assert.equal(unavailable.status, 409); assert.equal(unavailable.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      } finally { ledgerNow = now; }
    });

    await check('编辑/删除审计或回执失败时整体回滚，原键可重试', async () => {
      for (const [trigger, table, timing, operation, body] of [
        ['edit_audit_failure', 'ledger_audits', 'BEFORE INSERT', 'edit',
          async () => { const c = await post(tokenA, baseEntry()); return { id: c.body.data.id, body: { version: 1, note: 'x' } }; }],
        ['edit_receipt_failure', 'ledger_requests', 'BEFORE UPDATE', 'edit',
          async () => { const c = await post(tokenA, baseEntry()); return { id: c.body.data.id, body: { version: 1, note: 'y' } }; }],
        ['delete_audit_failure', 'ledger_audits', 'BEFORE INSERT', 'delete',
          async () => { const c = await post(tokenA, baseEntry()); return { id: c.body.data.id, body: null }; }],
      ]) {
        const { id: entryId, body: mutationBody } = await body();
        const requestKey = key(), before = await counts();
        await instance.query(database, `CREATE TRIGGER ${trigger} ${timing} ON ${table} FOR EACH ROW
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private mutation failure'`);
        try {
          const failed = operation === 'edit'
            ? await patch(tokenA, entryId, mutationBody, requestKey)
            : await del(tokenA, entryId, 1, requestKey);
          assert.equal(failed.status, 503); assert.equal(failed.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
          assert.deepEqual(await counts(), before);
        } finally { await instance.query(database, `DROP TRIGGER ${trigger}`); }
        const retried = operation === 'edit'
          ? await patch(tokenA, entryId, mutationBody, requestKey)
          : await del(tokenA, entryId, 1, requestKey);
        assert.equal(retried.status, 200);
      }
      assert.ok(!logs.join('\n').includes('synthetic private'));
    });

    await check('编辑提交后响应丢失，使用原键确认不重复操作', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const original = prisma.$transaction.bind(prisma), requestKey = key(), editBody = { version: 1, amount: '99.00' };
      const before = await counts();
      let loseAcknowledgement = true;
      prisma.$transaction = async (...args) => {
        const value = await original(...args);
        if (loseAcknowledgement && value?.amount === '99.00') {
          loseAcknowledgement = false; throw new Error('synthetic private lost edit acknowledgement');
        }
        return value;
      };
      let failed;
      try { failed = await patch(tokenA, entryId, editBody, requestKey); }
      finally { prisma.$transaction = original; }
      assert.equal(failed.status, 503); assert.equal(failed.body.error.code, 'LEDGER_RESULT_UNKNOWN');
      // Verify edit WAS committed despite lost acknowledgement
      assert.deepEqual(await counts(), { ...before, requests: before.requests + 1, audits: before.audits + 1 });
      // Replay returns the original result
      const recovered = await patch(tokenA, entryId, editBody, requestKey);
      assert.equal(recovered.status, 200); assert.equal(recovered.body.data.amount, '99.00');
      assert.deepEqual(await counts(), { ...before, requests: before.requests + 1, audits: before.audits + 1 });
    });

    await check('删除提交后响应丢失，使用原键确认不重复操作', async () => {
      const created = await post(tokenA, baseEntry()); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const original = prisma.$transaction.bind(prisma), requestKey = key();
      const before = await counts();
      let loseAcknowledgement = true;
      prisma.$transaction = async (...args) => {
        const value = await original(...args);
        if (loseAcknowledgement && value?.deleted === true) {
          loseAcknowledgement = false; throw new Error('synthetic private lost delete acknowledgement');
        }
        return value;
      };
      let failed;
      try { failed = await del(tokenA, entryId, 1, requestKey); }
      finally { prisma.$transaction = original; }
      assert.equal(failed.status, 503); assert.equal(failed.body.error.code, 'LEDGER_RESULT_UNKNOWN');
      // Verify delete WAS committed
      assert.deepEqual(await counts(), { ...before, entries: before.entries - 1, tombstones: before.tombstones + 1,
        requests: before.requests + 1, audits: before.audits + 1 });
      // Replay returns {id, deleted: true}
      const recovered = await del(tokenA, entryId, 1, requestKey);
      assert.equal(recovered.status, 200); assert.equal(recovered.body.data.id, entryId);
      assert.equal(recovered.body.data.deleted, true);
      // §13.4.7: confirmation needs no active row and creates no second tombstone or trace.
      assert.deepEqual(await counts(), { ...before, entries: before.entries - 1, tombstones: before.tombstones + 1,
        requests: before.requests + 1, audits: before.audits + 1 });
    });

    await check('同一外部键在创建/编辑/删除三个操作域独立使用，删除后创建与编辑原键不可重建', async () => {
      const shared = key(), createBody = baseEntry();
      const created = await post(tokenA, createBody, shared); assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      const editBody = { version: 1, merchant: '共享键商户' };
      const edited = await patch(tokenA, entryId, editBody, shared);
      assert.equal(edited.status, 200); assert.equal(edited.body.data.version, 2);
      assert.deepEqual((await post(tokenA, createBody, shared)).body, created.body, 'create domain unaffected by edit');
      assert.deepEqual((await patch(tokenA, entryId, editBody, shared)).body, edited.body);
      const deleted = await del(tokenA, entryId, 2, shared); assert.equal(deleted.status, 200);
      const rows = await instance.query(database, 'SELECT operation, state FROM ledger_requests WHERE user_id = ? AND (entry_id = ? OR tombstone_id IN (SELECT id FROM ledger_tombstones WHERE original_entry_id = ?)) ORDER BY operation', [users[0].id, entryId, entryId]);
      assert.deepEqual(rows.map((r) => r.operation), ['create_ledger_entry', 'delete_ledger_entry', 'edit_ledger_entry']);
      for (const [response, code] of [[await post(tokenA, createBody, shared), 'IDEMPOTENCY_RESULT_UNAVAILABLE'],
        [await patch(tokenA, entryId, editBody, shared), 'IDEMPOTENCY_RESULT_UNAVAILABLE'],
        [await post(tokenA, { ...createBody, amount: '1.00' }, shared), 'IDEMPOTENCY_CONFLICT'],
        [await patch(tokenA, entryId, { ...editBody, merchant: '别的' }, shared), 'IDEMPOTENCY_CONFLICT']]) {
        assert.equal(response.status, 409); assert.equal(response.body.error.code, code);
      }
      assert.deepEqual((await del(tokenA, entryId, 2, shared)).body, deleted.body);
    });

    const freshUser = async (account) => {
      const user = { id: id(), account, passwordHash: hash };
      await prisma.user.create({ data: user });
      const category = { id: id(), userId: user.id, name: '餐饮', icon: 'food', direction: 'expense' };
      const income = { id: id(), userId: user.id, name: '工资', icon: 'salary', direction: 'income' };
      await prisma.category.createMany({ data: [category, income] });
      return { user, category, income, token: await login(account) };
    };
    const entryState = async (entryId) => ({
      entry: (await instance.query(database, 'SELECT id, amount_minor, merchant, note, version FROM ledger_entries WHERE id = ?', [entryId]))
        .map((r) => ({ ...r, amount_minor: String(r.amount_minor) })),
      receipts: await instance.query(database, `SELECT operation, state, result IS NULL AS cleared, entry_id, tombstone_id
        FROM ledger_requests WHERE entry_id = ? ORDER BY operation, created_at`, [entryId]),
      tombstones: Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_tombstones WHERE original_entry_id = ?', [entryId]))[0].n),
      audits: await instance.query(database, 'SELECT operation FROM ledger_audits WHERE entry_id = ? ORDER BY created_at, operation', [entryId]),
    });
    const requestRows = (userId, operation) => instance.query(database,
      'SELECT COUNT(*) AS n FROM ledger_requests WHERE user_id = ? AND operation = ?', [userId, operation]).then((r) => Number(r[0].n));

    await check('真实 MySQL 快速账目后补分类、商户、备注；GET 详情→PATCH→冲突→重新 GET→新键', async () => {
      const quick = await post(tokenA, { amount: '8.80', direction: 'expense' }); assert.equal(quick.status, 201);
      const entryId = quick.body.data.id;
      const detail = await request(app.getHttpServer()).get(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokenA}`);
      assert.equal(detail.status, 200); assert.equal(detail.body.data.merchant, null); assert.equal(detail.body.data.version, 1);
      const filled = await patch(tokenA, entryId, { version: detail.body.data.version, categoryId: categories[0].id, merchant: '便利店', note: '后补' });
      assert.equal(filled.status, 200);
      assert.deepEqual([filled.body.data.categoryId, filled.body.data.merchant, filled.body.data.note, filled.body.data.version, filled.body.data.createdAt],
        [categories[0].id, '便利店', '后补', 2, quick.body.data.createdAt]);
      // The list range is half-open [from, to): query the quick entry's business day only.
      const nextDay = new Date(Date.parse(`${quick.body.data.occurredOn}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const listed = await request(app.getHttpServer()).get(`/ledger/entries?from=${quick.body.data.occurredOn}&to=${nextDay}&limit=100`)
        .set('Authorization', `Bearer ${tokenA}`);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      const item = listed.body.data.items.find((i) => i.id === entryId);
      assert.equal(item.merchant, '便利店'); assert.equal(item.version, 2);
      // A stale client (still holding version 1) conflicts, re-reads, and retries with a NEW key.
      const staleKey = key(), editRows = await requestRows(users[0].id, 'edit_ledger_entry');
      const stale = await patch(tokenA, entryId, { version: 1, note: '旧版本' }, staleKey);
      assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'LEDGER_VERSION_CONFLICT');
      assert.equal(await requestRows(users[0].id, 'edit_ledger_entry'), editRows, 'a conflict leaves no request row');
      const reread = await request(app.getHttpServer()).get(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokenA}`);
      assert.equal(reread.body.data.version, 2);
      const retried = await patch(tokenA, entryId, { version: reread.body.data.version, note: '确认后' });
      assert.equal(retried.status, 200); assert.equal(retried.body.data.version, 3);
      // The failed attempt left no request row, so its key is not burned by the conflict.
      const reuse = await patch(tokenA, entryId, { version: 3, note: '复用冲突键' }, staleKey);
      assert.equal(reuse.status, 200);
      // Changing direction while a category is set requires an explicit category decision.
      const implicit = await patch(tokenA, entryId, { version: 4, direction: 'income' });
      assert.equal(implicit.status, 400); assert.equal(implicit.body.error.code, 'CATEGORY_UNAVAILABLE');
      const explicit = await patch(tokenA, entryId, { version: 4, direction: 'income', categoryId: categories[1].id });
      assert.equal(explicit.status, 200); assert.equal(explicit.body.data.direction, 'income');
      // GET detail → DELETE with the version just read.
      const latest = await request(app.getHttpServer()).get(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokenA}`);
      const removed = await del(tokenA, entryId, latest.body.data.version); assert.equal(removed.status, 200);
    });

    await check('真实 MySQL 编辑重验分类：他人/不存在/方向不符（带或不带 direction）统一拒绝且不改动、不占键', async () => {
      const foreign = [
        { id: id(), userId: users[1].id, name: '他人支出', icon: 'food', direction: 'expense' },
        { id: id(), userId: users[1].id, name: '他人收入', icon: 'salary', direction: 'income' },
      ];
      await prisma.category.createMany({ data: foreign });
      for (const body of [
        { categoryId: foreign[0].id },                         // other user's, same direction
        { categoryId: categories[1].id },                      // own, but direction mismatch (FK path)
        { categoryId: id() },                                  // does not exist
        { direction: 'income', categoryId: foreign[1].id },    // other user's, explicit direction
        { direction: 'income', categoryId: categories[0].id }, // own, explicit mismatched direction
        { direction: 'income' },                               // direction change keeping old category
      ]) {
        const entryId = (await post(tokenA, baseEntry())).body.data.id;
        const before = await entryState(entryId), totals = await counts();
        const requestKey = key();
        const refused = await patch(tokenA, entryId, { version: 1, ...body }, requestKey);
        assert.equal(refused.status, 400, JSON.stringify(body));
        assert.equal(refused.body.error.code, 'CATEGORY_UNAVAILABLE', JSON.stringify(body));
        assert.ok(!JSON.stringify(refused.body).includes(users[1].id));
        assert.deepEqual(await entryState(entryId), before); assert.deepEqual(await counts(), totals);
        // Rolled back with the transaction, so the same key is free for the corrected attempt.
        const corrected = await patch(tokenA, entryId, { version: 1, direction: 'income', categoryId: categories[1].id }, requestKey);
        assert.equal(corrected.status, 200); assert.equal(corrected.body.data.categoryId, categories[1].id);
      }
    });

    await check('§13.4.1 编辑业务日期及金额/方向/日期显式 null 与非法值拒绝，拒绝不持久化、不占键', async () => {
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      for (const [body, code] of [
        [{ amount: null }, 'INVALID_REQUEST'], [{ direction: null }, 'INVALID_REQUEST'], [{ occurredOn: null }, 'INVALID_REQUEST'],
        [{ amount: '0.00' }, 'INVALID_AMOUNT'], [{ amount: '1.001' }, 'INVALID_AMOUNT'],
        [{ occurredOn: '2026-02-30' }, 'INVALID_BUSINESS_DATE'], [{ direction: 'transfer' }, 'INVALID_DIRECTION'],
      ]) {
        const before = await entryState(entryId), totals = await counts(), requestKey = key();
        const refused = await patch(tokenA, entryId, { version: 1, ...body }, requestKey);
        assert.equal(refused.status, 400, JSON.stringify(body)); assert.equal(refused.body.error.code, code, JSON.stringify(body));
        assert.deepEqual(await entryState(entryId), before); assert.deepEqual(await counts(), totals);
      }
      const moved = await patch(tokenA, entryId, { version: 1, occurredOn: '2026-10-31', amount: '0.01', note: null });
      assert.equal(moved.status, 200);
      assert.deepEqual([moved.body.data.occurredOn, moved.body.data.amount, moved.body.data.note, moved.body.data.version],
        ['2026-10-31', '0.01', null, 2]);
      const stored = await instance.query(database, 'SELECT CAST(occurred_on AS CHAR) AS d, amount_minor AS a, note FROM ledger_entries WHERE id = ?', [entryId]);
      assert.deepEqual([stored[0].d, String(stored[0].a), stored[0].note], ['2026-10-31', '1', null]);
    });

    await check('§13.4.2 他人与不存在账目编辑/删除得到不可区分的 404，账目、请求、墓碑、追溯均无变化', async () => {
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      const snapshot = async () => ({ totals: await counts(), state: await entryState(entryId),
        requestsB: await requestRows(users[1].id, 'edit_ledger_entry') + await requestRows(users[1].id, 'delete_ledger_entry') });
      const before = await snapshot();
      const bodies = [];
      for (const target of [entryId, id()]) {
        const edited = await patch(tokenB, target, { version: 1, note: '越权' });
        const deleted = await del(tokenB, target, 1);
        for (const response of [edited, deleted]) {
          assert.equal(response.status, 404); bodies.push(response.body);
        }
        assert.deepEqual(await snapshot(), before, `no side effect for ${target === entryId ? 'foreign' : 'missing'} entry`);
      }
      // Owner's own request on a missing id behaves the same.
      for (const response of [await patch(tokenA, id(), { version: 1, note: 'x' }), await del(tokenA, id(), 1)]) {
        assert.equal(response.status, 404); bodies.push(response.body);
      }
      assert.deepEqual(await snapshot(), before);
      for (const body of bodies) assert.deepEqual(body, bodies[0], 'foreign and missing entries must be indistinguishable');
      assert.equal(bodies[0].error.code, 'NOT_FOUND');
    });

    await check('§13.4.5 同一编辑/删除键用于另一账目或另一前置版本稳定冲突，不执行第二次', async () => {
      const first = (await post(tokenA, baseEntry())).body.data.id;
      const second = (await post(tokenA, baseEntry())).body.data.id;
      const editKey = key(), editBody = { version: 1, note: '首个' };
      const edited = await patch(tokenA, first, editBody, editKey); assert.equal(edited.status, 200);
      const before = { totals: await counts(), first: await entryState(first), second: await entryState(second) };
      for (const [target, body] of [[second, editBody], [first, { ...editBody, version: 2 }], [second, { version: 1, note: '另一个' }]]) {
        const response = await patch(tokenA, target, body, editKey);
        assert.equal(response.status, 409); assert.equal(response.body.error.code, 'IDEMPOTENCY_CONFLICT');
      }
      assert.deepEqual({ totals: await counts(), first: await entryState(first), second: await entryState(second) }, before);
      const deleteKey = key();
      assert.equal((await del(tokenA, second, 1, deleteKey)).status, 200);
      const third = (await post(tokenA, baseEntry())).body.data.id;
      const afterDelete = { totals: await counts(), first: await entryState(first), third: await entryState(third) };
      for (const [target, version] of [[third, 1], [first, 2]]) {
        const response = await del(tokenA, target, version, deleteKey);
        assert.equal(response.status, 409); assert.equal(response.body.error.code, 'IDEMPOTENCY_CONFLICT');
      }
      assert.deepEqual({ totals: await counts(), first: await entryState(first), third: await entryState(third) }, afterDelete);
      assert.deepEqual((await patch(tokenA, first, editBody, editKey)).body, edited.body, 'original key still replays');
    });

    await check('§13.4.11 编辑 A 回执到期清理后：B 的当前值不冒充 A，A 原键同载荷不可确认、异载荷冲突，B 仍可重放', async () => {
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      const keyA = key(), bodyA = { version: 1, amount: '20.00', merchant: '商户A' };
      const editA = await patch(tokenA, entryId, bodyA, keyA); assert.equal(editA.status, 200);
      const keyB = key(), bodyB = { version: 2, amount: '30.00', merchant: '商户B', note: '编辑B' };
      const editB = await patch(tokenA, entryId, bodyB, keyB); assert.equal(editB.status, 200);
      // A's receipt is identified by the version its edit produced, then cleared as expiry would.
      const receiptA = await instance.query(database, `SELECT id FROM ledger_requests
        WHERE user_id = ? AND operation = 'edit_ledger_entry' AND entry_id = ? AND result_version = 2`, [users[0].id, entryId]);
      assert.equal(receiptA.length, 1);
      await instance.query(database, 'UPDATE ledger_requests SET result = NULL WHERE id = ?', [receiptA[0].id]);
      const before = { totals: await counts(), state: await entryState(entryId) };
      const sameA = await patch(tokenA, entryId, bodyA, keyA);
      assert.equal(sameA.status, 409); assert.equal(sameA.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      assert.ok(!JSON.stringify(sameA.body).includes('30.00') && !JSON.stringify(sameA.body).includes('商户B'));
      const otherA = await patch(tokenA, entryId, { ...bodyA, merchant: '商户C' }, keyA);
      assert.equal(otherA.status, 409); assert.equal(otherA.body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual({ totals: await counts(), state: await entryState(entryId) }, before, 'A must not execute again');
      assert.deepEqual((await patch(tokenA, entryId, bodyB, keyB)).body, editB.body);
    });

    await check('真实 MySQL 同 version 并发编辑只有一个胜者，其余确定返回版本冲突', async () => {
      const created = await post(tokenA, baseEntry()); const entryId = created.body.data.id;
      const responses = await Promise.all(['11.00', '12.00', '13.00', '14.00', '15.00']
        .map((amount) => patch(tokenA, entryId, { version: 1, amount })));
      const winners = responses.filter((r) => r.status === 200);
      assert.equal(winners.length, 1, JSON.stringify(responses.map((r) => [r.status, r.body.error?.code])));
      for (const loser of responses.filter((r) => r.status !== 200)) {
        assert.equal(loser.status, 409); assert.equal(loser.body.error.code, 'LEDGER_VERSION_CONFLICT');
      }
      const state = await entryState(entryId);
      assert.equal(state.entry[0].version, 2); assert.equal(state.entry[0].amount_minor, String(Math.round(Number(winners[0].body.data.amount) * 100)));
      assert.deepEqual(state.audits.map((a) => a.operation), ['create', 'edit']);
      assert.equal(state.receipts.filter((r) => r.operation === 'edit_ledger_entry').length, 1);
    });

    await check('真实 MySQL 编辑/删除两种先后顺序及并发竞争均只有一个确定胜者', async () => {
      // Edit first: delete with the pre-edit version loses with a version conflict; entry intact.
      const a = (await post(tokenA, baseEntry())).body.data.id;
      assert.equal((await patch(tokenA, a, { version: 1, note: '先编辑' })).status, 200);
      const lateDelete = await del(tokenA, a, 1);
      assert.equal(lateDelete.status, 409); assert.equal(lateDelete.body.error.code, 'LEDGER_VERSION_CONFLICT');
      assert.equal((await entryState(a)).entry[0].version, 2); assert.equal((await entryState(a)).tombstones, 0);
      // Delete first: a later edit cannot resurrect or touch it and sees NOT_FOUND.
      const b = (await post(tokenA, baseEntry())).body.data.id;
      assert.equal((await del(tokenA, b, 1)).status, 200);
      const lateEdit = await patch(tokenA, b, { version: 1, note: '后编辑' });
      assert.equal(lateEdit.status, 404); assert.equal(lateEdit.body.error.code, 'NOT_FOUND');
      assert.equal((await entryState(b)).tombstones, 1); assert.deepEqual((await entryState(b)).entry, []);
      // Concurrent race, repeated: exactly one winner each round, loser is 409 or 404, never both 200.
      const outcomes = new Set();
      for (let round = 0; round < 12; round++) {
        const entryId = (await post(tokenA, baseEntry())).body.data.id;
        const [edit, remove] = round % 2 === 0
          ? await Promise.all([patch(tokenA, entryId, { version: 1, note: `竞争${round}` }), del(tokenA, entryId, 1)])
          : await Promise.all([del(tokenA, entryId, 1), patch(tokenA, entryId, { version: 1, note: `竞争${round}` })]).then(([d, e]) => [e, d]);
        const state = await entryState(entryId);
        if (edit.status === 200) {
          assert.equal(remove.status, 409); assert.equal(remove.body.error.code, 'LEDGER_VERSION_CONFLICT');
          assert.equal(state.entry[0].version, 2); assert.equal(state.tombstones, 0);
          outcomes.add('edit');
        } else {
          assert.equal(remove.status, 200, JSON.stringify([edit.status, edit.body.error?.code, remove.status, remove.body.error?.code]));
          assert.equal(edit.status, 404); assert.equal(edit.body.error.code, 'NOT_FOUND');
          assert.deepEqual(state.entry, []); assert.equal(state.tombstones, 1);
          outcomes.add('delete');
        }
      }
      assert.ok(outcomes.size >= 1);
    });

    await check('真实 MySQL 双实例同键并发删除/编辑只形成一个结果和一个墓碑', async () => {
      peer = await openApp();
      const via = (target, token, method, path, requestKey) => request(target.getHttpServer())[method](path)
        .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey);
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      const editKey = key();
      const edits = await Promise.all([app, peer, app, peer].map((target) =>
        via(target, tokenA, 'patch', `/ledger/entries/${entryId}`, editKey).send({ version: 1, note: '双实例' })));
      const editOk = edits.filter((r) => r.status === 200);
      assert.ok(editOk.length >= 1);
      for (const r of edits) assert.ok(r.status === 200 || (r.status === 409 && r.body.error.code === 'REQUEST_IN_PROGRESS'), JSON.stringify(r.body));
      for (const r of editOk) assert.deepEqual(r.body, editOk[0].body);
      assert.equal((await entryState(entryId)).entry[0].version, 2);
      const deleteKey = key();
      const deletes = await Promise.all([app, peer, peer, app].map((target) =>
        via(target, tokenA, 'delete', `/ledger/entries/${entryId}`, deleteKey).set('X-Ledger-Version', '2')));
      const deleteOk = deletes.filter((r) => r.status === 200);
      assert.ok(deleteOk.length >= 1);
      for (const r of deletes) assert.ok(r.status === 200 || (r.status === 409 && r.body.error.code === 'REQUEST_IN_PROGRESS'), JSON.stringify(r.body));
      for (const r of deleteOk) assert.deepEqual(r.body, { data: { id: entryId, deleted: true } });
      const state = await entryState(entryId);
      assert.equal(state.tombstones, 1); assert.deepEqual(state.entry, []);
      const deleteAudits = await instance.query(database, `SELECT COUNT(*) AS n FROM ledger_audits a JOIN ledger_tombstones t ON t.id = a.tombstone_id
        WHERE t.original_entry_id = ? AND a.operation = 'delete'`, [entryId]);
      assert.equal(Number(deleteAudits[0].n), 1);
      // After the race settles, both instances replay the same single result.
      for (const target of [app, peer]) {
        const replay = await via(target, tokenA, 'delete', `/ledger/entries/${entryId}`, deleteKey).set('X-Ledger-Version', '2');
        assert.equal(replay.status, 200); assert.deepEqual(replay.body, { data: { id: entryId, deleted: true } });
      }
      // Service restart: a fresh instance still recognises the key from the database alone.
      await peer.close(); peer = await openApp();
      const afterRestart = await via(peer, tokenA, 'delete', `/ledger/entries/${entryId}`, deleteKey).set('X-Ledger-Version', '2');
      assert.equal(afterRestart.status, 200);
      const newKey = await via(peer, tokenA, 'delete', `/ledger/entries/${entryId}`, key()).set('X-Ledger-Version', '2');
      assert.equal(newKey.status, 404); assert.equal(newKey.body.error.code, 'NOT_FOUND');
    });

    // ---- Independent OS processes as service instances (own pool, event loop and module graph) ----
    const spawnInstance = () => new Promise((ready, reject) => {
      const child = fork(resolve(root, 'test/migration/ledger-mutations-child.mjs'), [], { cwd: root,
        env: { ...process.env, LEDGER_TEST_KEY: config.keys.get('v1').toString('base64url') },
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 30000 });
      const state = { child, result: undefined, armed: undefined, started: false };
      state.exit = new Promise((done) => child.once('exit', (exitCode) => {
        if (!state.started) reject(new Error(`记账子进程启动失败（code=${exitCode}）`));
        done(exitCode);
      }));
      child.once('error', () => reject(new Error('记账子进程启动失败')));
      child.on('message', (message) => {
        if (message?.ready) { state.started = true; ready(state); }
        else if (message?.armed) state.armed?.();
        else state.result = message;
      });
    });
    /** Arms every process with its batch, then releases all of them at once. */
    const runInProcesses = async (batches) => {
      const instances = await Promise.all(batches.map(() => spawnInstance()));
      await Promise.all(instances.map((state, index) => new Promise((armed) => {
        state.armed = armed; state.child.send({ token: tokenA, batch: batches[index] });
      })));
      for (const state of instances) state.child.send({ go: true });
      const exitCodes = await Promise.all(instances.map((state) => state.exit));
      assert.deepEqual(exitCodes, instances.map(() => 0), '记账子进程失败或超时');
      const pids = instances.map((state) => state.result.pid);
      assert.equal(new Set([...pids, process.pid]).size, pids.length + 1, 'each instance must be its own process');
      return instances.flatMap((state) => state.result.responses);
    };
    const settled = (responses, label) => {
      for (const r of responses) {
        assert.ok(r.status === 200 || (r.status === 409 && r.body.error.code === 'REQUEST_IN_PROGRESS'), `${label}: ${JSON.stringify(r)}`);
      }
      const ok = responses.filter((r) => r.status === 200);
      assert.ok(ok.length >= 1, `${label}: no winner`);
      for (const r of ok) assert.deepEqual(r.body, ok[0].body, `${label}: replies differ`);
      return ok[0].body;
    };

    await check('独立进程多实例：同键并发编辑/删除只形成一个结果，跨键编辑/删除竞争只有一个胜者', async () => {
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      const path = `/ledger/entries/${entryId}`;
      const editKey = key(), editReq = { method: 'patch', path, key: editKey, body: { version: 1, note: '多进程' } };
      const edited = settled(await runInProcesses([[editReq, editReq], [editReq, editReq]]), 'same-key edit');
      assert.equal(edited.data.version, 2);
      let state = await entryState(entryId);
      assert.equal(state.entry[0].version, 2);
      assert.deepEqual(state.audits.map((a) => a.operation), ['create', 'edit']);
      assert.equal(state.receipts.filter((r) => r.operation === 'edit_ledger_entry').length, 1);
      const deleteKey = key(), deleteReq = { method: 'delete', path, key: deleteKey, version: 2 };
      const deleted = settled(await runInProcesses([[deleteReq, deleteReq], [deleteReq, deleteReq]]), 'same-key delete');
      assert.deepEqual(deleted, { data: { id: entryId, deleted: true } });
      state = await entryState(entryId);
      assert.deepEqual(state.entry, []); assert.equal(state.tombstones, 1);
      const deleteAudits = await instance.query(database, `SELECT COUNT(*) AS n FROM ledger_audits a JOIN ledger_tombstones t
        ON t.id = a.tombstone_id WHERE t.original_entry_id = ? AND a.operation = 'delete'`, [entryId]);
      assert.equal(Number(deleteAudits[0].n), 1);
      // The processes are gone; this process confirms the same single result from the database.
      const replay = await del(tokenA, entryId, 2, deleteKey);
      assert.equal(replay.status, 200); assert.deepEqual(replay.body, deleted);
      // Different keys, different processes: edit and delete race on the same version.
      for (let round = 0; round < 4; round++) {
        const raced = (await post(tokenA, baseEntry())).body.data.id;
        const racePath = `/ledger/entries/${raced}`;
        const [edit, remove] = await runInProcesses([
          [{ method: 'patch', path: racePath, key: key(), body: { version: 1, note: `进程竞争${round}` } }],
          [{ method: 'delete', path: racePath, key: key(), version: 1 }],
        ]);
        const after = await entryState(raced);
        if (edit.status === 200) {
          assert.equal(remove.status, 409); assert.equal(remove.body.error.code, 'LEDGER_VERSION_CONFLICT');
          assert.equal(after.entry[0].version, 2); assert.equal(after.tombstones, 0);
        } else {
          assert.equal(remove.status, 200, JSON.stringify([edit, remove]));
          assert.equal(edit.status, 404); assert.equal(edit.body.error.code, 'NOT_FOUND');
          assert.deepEqual(after.entry, []); assert.equal(after.tombstones, 1);
        }
      }
    });

    await check('分类在编辑校验期间被并发删除或改方向：编辑被阻塞后安全失败，回滚对照可成功', async () => {
      const target = new URL(instance.url(database));
      const holder = await mariadb.createConnection({ host: target.hostname, port: Number(target.port),
        user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
        database: target.pathname.slice(1), allowPublicKeyRetrieval: true });
      holder.on('error', () => {});
      // Proves the edit actually reached the category-dependent statement and is blocked there by
      // the uncommitted category change (not a vacuous pass). MySQL 8.4 does not always report a
      // const-table locking read as LOCK WAIT in INNODB_TRX, so the statement itself is observed.
      const running = async (statement) => (await instance.query(database,
        "SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE DB = ? AND COMMAND <> 'Sleep' AND INFO IS NOT NULL", [database]))
        .some((row) => statement.test(row.info));
      const waitForBlocked = async (pending, statement, label) => {
        let early;
        pending.then((r) => { early = r; });
        for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
          if (early) assert.fail(`${label}: edit returned before blocking: ${early.status} ${JSON.stringify(early.body)}`);
          if (await running(statement)) {
            await new Promise((r) => setTimeout(r, 300));
            assert.ok(!early && await running(statement), `${label}: statement was not blocked`);
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        const seen = await instance.query(database, "SELECT STATE AS state, LEFT(INFO, 160) AS info FROM information_schema.PROCESSLIST WHERE DB = ? AND COMMAND <> 'Sleep'", [database]);
        assert.fail(`${label}: edit never reached the category-dependent statement ${JSON.stringify(seen)}`);
      };
      const category = async (direction) => {
        const row = { id: id(), userId: users[0].id, name: `竞争${randomBytes(3).toString('hex')}`, icon: 'food', direction };
        await prisma.category.create({ data: row }); return row.id;
      };
      try {
        const lockedRead = /^\s*SELECT id FROM categories/;
        const entryUpdate = /^\s*UPDATE\s+`?\w*`?\.?`?ledger_entries`?\s+SET/i;
        // A category UPDATE also share-locks its users row (categories -> users FK), so the edit is
        // serialized even earlier, at the per-user write lock taken by authorizeWrite.
        const userWriteLock = /FROM users[\s\S]*FOR UPDATE/;
        for (const [label, direction, sql, body, statement] of [
          // Explicit direction: in-transaction locking read validates, a concurrent delete races it.
          ['显式方向·校验期间并发删除', 'income', 'DELETE FROM categories WHERE id = ?',
            (c) => ({ version: 1, direction: 'income', categoryId: c }), lockedRead],
          // Direction omitted: only the composite FK guards the write, a concurrent delete races it.
          ['省略方向·外键检查期间并发删除', 'expense', 'DELETE FROM categories WHERE id = ?',
            (c) => ({ version: 1, categoryId: c }), entryUpdate],
          ['显式方向·并发改分类方向', 'income', "UPDATE categories SET direction = 'expense' WHERE id = ?",
            (c) => ({ version: 1, direction: 'income', categoryId: c }), userWriteLock],
          ['省略方向·并发改分类方向', 'expense', "UPDATE categories SET direction = 'income' WHERE id = ?",
            (c) => ({ version: 1, categoryId: c }), userWriteLock],
        ]) {
          for (const outcome of ['commit', 'rollback']) {
            const entryId = (await post(tokenA, baseEntry())).body.data.id;
            const categoryId = await category(direction);
            const before = await entryState(entryId), totals = await counts();
            await holder.beginTransaction();
            await holder.query(sql, [categoryId]);
            const pending = patch(tokenA, entryId, body(categoryId)).then((r) => r);
            await waitForBlocked(pending, statement, `${label}/${outcome}`);
            await (outcome === 'commit' ? holder.commit() : holder.rollback());
            const response = await pending;
            if (outcome === 'commit') {
              assert.equal(response.status, 400, `${label}: ${JSON.stringify(response.body)}`);
              assert.equal(response.body.error.code, 'CATEGORY_UNAVAILABLE', label);
              assert.deepEqual(await entryState(entryId), before, `${label}: entry untouched`);
              assert.deepEqual(await counts(), totals, `${label}: nothing persisted`);
            } else {
              assert.equal(response.status, 200, `${label} rollback control: ${JSON.stringify(response.body)}`);
              assert.equal(response.body.data.categoryId, categoryId);
              // Once referenced, the category can no longer be removed underneath the entry.
              await assert.rejects(instance.query(database, 'DELETE FROM categories WHERE id = ?', [categoryId]),
                (error) => error.errno === 1451, `${label}: referenced category must be protected`);
            }
          }
        }
      } finally { await holder.end().catch(() => {}); }
    });

    await check('编辑/删除各故障步骤注入失败均整体回滚（含未满 24h 回执），原键恢复后只执行一次', async () => {
      const raise = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private mutation failure'";
      const cases = [
        ['edit', 'edit_entry_update_failure', `BEFORE UPDATE ON ledger_entries FOR EACH ROW ${raise}`],
        ['edit', 'edit_receipt_write_failure', `BEFORE UPDATE ON ledger_requests FOR EACH ROW
          BEGIN IF OLD.state = 'pending' AND NEW.state = 'succeeded' THEN ${raise}; END IF; END`],
        ['delete', 'delete_entry_failure', `BEFORE DELETE ON ledger_entries FOR EACH ROW ${raise}`],
        ['delete', 'delete_tombstone_failure', `BEFORE INSERT ON ledger_tombstones FOR EACH ROW ${raise}`],
        ['delete', 'delete_trace_transfer_failure', `BEFORE UPDATE ON ledger_audits FOR EACH ROW ${raise}`],
        ['delete', 'delete_old_receipt_clear_failure', `BEFORE UPDATE ON ledger_requests FOR EACH ROW
          BEGIN IF OLD.result IS NOT NULL AND NEW.result IS NULL THEN ${raise}; END IF; END`],
        ['delete', 'delete_receipt_write_failure', `BEFORE UPDATE ON ledger_requests FOR EACH ROW
          BEGIN IF OLD.state = 'pending' AND NEW.state = 'succeeded' THEN ${raise}; END IF; END`],
        ['delete', 'delete_audit_failure', `BEFORE INSERT ON ledger_audits FOR EACH ROW ${raise}`],
      ];
      for (const [operation, trigger, definition] of cases) {
        // A fresh entry with an edit, so both a create and an edit receipt younger than 24h exist.
        const entryId = (await post(tokenA, baseEntry())).body.data.id;
        assert.equal((await patch(tokenA, entryId, { version: 1, note: '回执' })).status, 200);
        const run = (requestKey) => operation === 'edit'
          ? patch(tokenA, entryId, { version: 2, merchant: trigger }, requestKey)
          : del(tokenA, entryId, 2, requestKey);
        const requestKey = key(), before = await entryState(entryId), totals = await counts();
        assert.equal(before.receipts.filter((r) => !r.cleared).length, 2, `${trigger}: live receipts expected`);
        await instance.query(database, `CREATE TRIGGER ${trigger} ${definition}`);
        try {
          const failed = await run(requestKey);
          assert.equal(failed.status, 503, `${trigger}: ${JSON.stringify(failed.body)}`);
          assert.equal(failed.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
          assert.deepEqual(await entryState(entryId), before, `${trigger}: state must roll back`);
          assert.deepEqual(await counts(), totals, `${trigger}: no row may survive`);
        } finally { await instance.query(database, `DROP TRIGGER ${trigger}`); }
        // The failed attempt did not burn its key: the same key now executes exactly once.
        const recovered = await run(requestKey); assert.equal(recovered.status, 200, trigger);
        const replay = await run(requestKey); assert.deepEqual(replay.body, recovered.body, trigger);
        const after = await counts();
        assert.deepEqual(after, operation === 'edit'
          ? { ...totals, requests: totals.requests + 1, audits: totals.audits + 1 }
          : { ...totals, entries: totals.entries - 1, tombstones: totals.tombstones + 1, requests: totals.requests + 1, audits: totals.audits + 1 }, trigger);
      }
      assert.ok(!logs.join('\n').includes('synthetic private'));
    });

    await check('删除后详情/列表/翻页/合计排除，墓碑与保留结构不含账单字段副本', async () => {
      const c = await freshUser('mutations_user_c');
      const make = async (amount, note) => (await post(c.token, { amount, direction: 'expense', categoryId: c.category.id,
        occurredOn: '2027-03-02', merchant: `商户${amount}`, note })).body.data;
      const kept = [await make('10.00', '保留一'), await make('30.00', '保留二'), await make('40.00', '保留三')];
      const gone = await make('20.00', '机密备注-删除');
      const range = 'from=2027-03-01&to=2027-03-31';
      const list = (suffix) => request(app.getHttpServer()).get(`/ledger/entries?${range}${suffix}`).set('Authorization', `Bearer ${c.token}`);
      assert.deepEqual((await list('&limit=100')).body.data.totals, { income: '0.00', expense: '100.00', balance: '-100.00' });
      assert.equal((await del(c.token, gone.id, 1)).status, 200);
      const detail = await request(app.getHttpServer()).get(`/ledger/entries/${gone.id}`).set('Authorization', `Bearer ${c.token}`);
      assert.equal(detail.status, 404); assert.equal(detail.body.error.code, 'NOT_FOUND');
      const seen = [];
      let cursor = '';
      for (let page = 0; page < 10; page++) {
        const response = await list(`&limit=1${cursor ? `&cursor=${cursor}` : ''}`); assert.equal(response.status, 200);
        assert.deepEqual(response.body.data.totals, { income: '0.00', expense: '80.00', balance: '-80.00' });
        seen.push(...response.body.data.items.map((i) => i.id));
        cursor = response.body.data.nextCursor; if (!cursor) break;
      }
      assert.deepEqual(seen.sort(), kept.map((e) => e.id).sort());
      // Retained structures for the deleted entry carry no amount/category/date/merchant/note copy.
      const tombstone = await instance.query(database, 'SELECT * FROM ledger_tombstones WHERE original_entry_id = ?', [gone.id]);
      assert.deepEqual(Object.keys(tombstone[0]).sort(), ['deleted_at', 'id', 'original_entry_id', 'user_id']);
      const retained = await instance.query(database, `SELECT r.result FROM ledger_requests r
        WHERE r.tombstone_id = ? AND r.operation <> 'delete_ledger_entry'`, [tombstone[0].id]);
      assert.ok(retained.length >= 1); for (const row of retained) assert.equal(row.result, null);
      const dump = JSON.stringify(await instance.query(database, `SELECT r.result, r.fingerprint, a.operation FROM ledger_requests r
        LEFT JOIN ledger_audits a ON a.tombstone_id = r.tombstone_id WHERE r.tombstone_id = ?`, [tombstone[0].id]));
      for (const secret of ['机密备注', '商户20', '20.00', '2027-03-02', c.category.id]) assert.ok(!dump.includes(secret), secret);
    });

    await check('result_version 覆盖活动 version 范围：65535→65536 编辑及清理后重建', async () => {
      const entryId = (await post(tokenA, baseEntry())).body.data.id;
      await instance.query(database, 'UPDATE ledger_entries SET version = 65535 WHERE id = ?', [entryId]);
      const editKey = key(), body = { version: 65535, note: '边界' };
      const edited = await patch(tokenA, entryId, body, editKey);
      assert.equal(edited.status, 200, JSON.stringify(edited.body)); assert.equal(edited.body.data.version, 65536);
      const row = await instance.query(database, `SELECT id, result_version FROM ledger_requests
        WHERE user_id = ? AND operation = 'edit_ledger_entry' AND entry_id = ? AND result_version IS NOT NULL`, [users[0].id, entryId]);
      assert.equal(row.length, 1); assert.equal(Number(row[0].result_version), 65536);
      await instance.query(database, 'UPDATE ledger_requests SET result = NULL WHERE id = ?', [row[0].id]);
      const rebuilt = await patch(tokenA, entryId, body, editKey);
      assert.equal(rebuilt.status, 200); assert.deepEqual(rebuilt.body, edited.body);
      assert.equal((await patch(tokenA, entryId, { version: 65536, note: '再编辑' })).body.data.version, 65537);
    });

    await check('手工清理入口：真实子进程只清除到期完整回执，去重证据保全，重建与冲突判断不变', async () => {
      const createKey = key(), createBody = { ...baseEntry(), merchant: '到期回执' };
      const old = await post(tokenA, createBody, createKey); assert.equal(old.status, 201);
      const fresh = await post(tokenA, baseEntry()); assert.equal(fresh.status, 201);
      // 23h old: still inside the 24h window. Together with the 25h receipt this pins the cutoff
      // to within ±1h, so a driver/session timezone shift of the Date parameter cannot pass.
      const near = await post(tokenA, baseEntry()); assert.equal(near.status, 201);
      await instance.query(database, 'UPDATE ledger_requests SET created_at = created_at - INTERVAL 23 HOUR WHERE entry_id = ?', [near.body.data.id]);
      const evidence =(entryId) => instance.query(database, `SELECT id, key_hash, fingerprint, state, entry_id, tombstone_id, result_version, created_at, result IS NULL AS cleared
        FROM ledger_requests WHERE entry_id = ? ORDER BY id`, [entryId]);
      // Age the first entry consistently by 25h (entry, create audit and receipt), as if it had
      // been committed 25h ago, so the receipt is expired and the first result remains provable.
      for (const sql of ['UPDATE ledger_entries SET created_at = created_at - INTERVAL 25 HOUR, updated_at = updated_at - INTERVAL 25 HOUR WHERE id = ?',
        'UPDATE ledger_audits SET created_at = created_at - INTERVAL 25 HOUR WHERE entry_id = ?',
        'UPDATE ledger_requests SET created_at = created_at - INTERVAL 25 HOUR WHERE entry_id = ?']) {
        await instance.query(database, sql, [old.body.data.id]);
      }
      const aged = new Date(Date.parse(old.body.data.createdAt) - 25 * 60 * 60 * 1000).toISOString();
      const before = await evidence(old.body.data.id);
      assert.equal(Number(before[0].cleared), 0);
      const script = resolve(root, 'scripts/db/ledger-receipt-cleanup.mjs');
      const env = { ...process.env };
      const run = () => promisify(execFile)(process.execPath, [script], { cwd: root, env, timeout: 60000, windowsHide: true });
      const first = await run();
      assert.match(first.stdout, /cleared=[1-9]\d* complete=true/);
      const after = await evidence(old.body.data.id);
      const durable = (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'cleared')));
      assert.deepEqual(durable(after), durable(before), 'dedup evidence untouched');
      assert.equal(Number(after[0].cleared), 1);
      assert.equal(Number((await evidence(fresh.body.data.id))[0].cleared), 0, 'receipts younger than 24h are kept');
      assert.equal(Number((await evidence(near.body.data.id))[0].cleared), 0, 'a 23h-old receipt is kept');
      const second = await run(); assert.match(second.stdout, /cleared=0 complete=true/);
      // Unchanged entry: the same key and payload rebuild the first result without re-executing.
      const entriesBefore = (await counts()).entries;
      const replay = await post(tokenA, createBody, createKey);
      assert.equal(replay.status, 201); assert.deepEqual(replay.body.data, { ...old.body.data, createdAt: aged, updatedAt: aged });
      assert.equal((await counts()).entries, entriesBefore);
      // After a later edit the first result is no longer provable: fail closed, never re-execute.
      assert.equal((await patch(tokenA, old.body.data.id, { version: 1, note: '后来改了' })).status, 200);
      const unavailable = await post(tokenA, createBody, createKey);
      assert.equal(unavailable.status, 409); assert.equal(unavailable.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      const other = await post(tokenA, { ...createBody, merchant: '别的商户' }, createKey);
      assert.equal(other.status, 409); assert.equal(other.body.error.code, 'IDEMPOTENCY_CONFLICT');
      // Bad invocation fails without echoing configuration.
      const bad = await promisify(execFile)(process.execPath, [script, 'extra'], { cwd: root, env, windowsHide: true }).catch((e) => e);
      assert.equal(bad.code, 1); assert.ok(!String(bad.stderr).includes(process.env.DATABASE_URL));
    });
  } finally {
    await peer?.close();
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
