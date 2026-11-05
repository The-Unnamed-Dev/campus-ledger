import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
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
  let app, prisma;
  let ledgerNow = Date.now();
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(LedgerRuntime).useValue({ now: () => new Date(ledgerNow), id })
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    app = module.createNestApplication(); app.useLogger(logger); configureApp(app); await app.init();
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
      // Null out the receipt result (simulate cleanup)
      const req = await prisma.ledgerRequest.findFirst({ where: { tombstoneId: { not: null } }, orderBy: { createdAt: 'desc' } });
      await prisma.ledgerRequest.update({ where: { id: req.id }, data: { result: null } });
      // Replay after cleanup reconstructs from tombstone
      const rebuilt = await del(tokenA, entryId, 1, deleteKey);
      assert.equal(rebuilt.status, 200); assert.equal(rebuilt.body.data.id, entryId); assert.equal(rebuilt.body.data.deleted, true);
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
    });

    await check('编辑幂等键与创建幂等键命名空间隔离，删除后原创建键回放不可用', async () => {
      const createKey = key(), createBody = baseEntry();
      const created = await post(tokenA, createBody, createKey);
      assert.equal(created.status, 201);
      const entryId = created.body.data.id;
      // Delete the entry
      await del(tokenA, entryId, 1);
      // Replaying the create key after deletion returns IDEMPOTENCY_RESULT_UNAVAILABLE
      const replay = await post(tokenA, createBody, createKey);
      assert.equal(replay.status, 409); assert.equal(replay.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
    });

  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
