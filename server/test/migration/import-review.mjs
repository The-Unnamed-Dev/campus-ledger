import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';

/** #66: duplicate detection, row review and source evidence on real HTTP and an isolated MySQL. */
export async function importReviewChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { ImportCleanupService } = await code('imports/import-cleanup.service.js');
  const { sourceKeyOf } = await code('imports/import-review.js');
  const { zip, workbook, ROW } = await import('../imports/xlsx-fixture.ts');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3003';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    const app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init(); return app;
  };
  const tx = (id) => `42000000000000000000000000${String(id).padStart(4, '0')}`;
  const row = (id, over = {}) => ROW.map((value, index) => over[index] ?? (index === 8 ? tx(id) : value));
  // Columns: 0 time, 1 type, 2 merchant, 3 product, 4 direction, 5 amount, 6 payment, 7 status, 8 transaction id.
  const file = (rows) => zip(workbook({ rows }));
  const sample = file([
    row(1), row(1), row(2, { 1: '零钱提现', 4: '/' }), row(3, { 1: '商户消费-退款', 4: '收入', 7: '已全额退款' }),
    row(4, { 5: { value: '0.001', type: 'n' } }), row(5), row(6, { 7: '支付失败' }),
  ]);
  let app, peer;
  try {
    app = await open(); peer = await open();
    const prisma = app.get(PrismaService), password = 'import review fixture password';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['a', 'b'].map((name) => ({ id: ledgerId(), account: `import_review_${name}`, passwordHash }));
    await prisma.user.createMany({ data: users });
    const categories = { expense: ledgerId(), income: ledgerId(), foreign: ledgerId() };
    await prisma.category.createMany({ data: [
      { id: categories.expense, userId: users[0].id, name: '餐饮', icon: 'food', direction: 'expense' },
      { id: categories.income, userId: users[0].id, name: '工资', icon: 'salary', direction: 'income' },
      { id: categories.foreign, userId: users[1].id, name: '餐饮', icon: 'food', direction: 'expense' },
    ] });
    const tokens = [];
    for (const user of users) tokens.push((await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
      .send({ account: user.account, password }).expect(200)).body.data.token);
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const upload = (bytes = sample, token = tokens[0]) => request(app.getHttpServer()).post('/imports')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', ledgerKey()).set('Content-Type', mime).send(bytes);
    const read = async (batch, token = tokens[0]) => {
      const current = (await request(app.getHttpServer()).get(`/imports/${batch}?version=1`).set('Authorization', `Bearer ${token}`)
        .expect((res) => assert.ok([200, 409].includes(res.status)))).body;
      const version = current.data?.version ?? (await prisma.importBatch.findUnique({ where: { id: batch } })).version;
      return (await request(app.getHttpServer()).get(`/imports/${batch}?version=${version}`).set('Authorization', `Bearer ${token}`).expect(200)).body.data;
    };
    const patch = (batch, ordinal, body, { key = ledgerKey(), token = tokens[0], target = app } = {}) => request(target.getHttpServer())
      .patch(`/imports/${batch}/rows/${ordinal}`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);
    const at = (rows, ordinal) => rows.find((item) => item.ordinal === ordinal);
    const counts = async () => ({ entries: await prisma.ledgerEntry.count(), evidences: await prisma.importSourceEvidence.count() });

    let batch;
    await check('导入审阅：上传判重区分正常、异常、中性、退款与文件内重复，默认决策不写账', async () => {
      const created = (await upload().expect(201)).body.data; batch = created.id;
      assert.equal(created.duplicateDetection, 'complete'); assert.equal(created.confirmationAvailable, false);
      const data = await read(batch);
      assert.equal(data.summary.stagingVersion, 2);
      assert.deepEqual(data.summary.duplicates, { inFile: 1, history: 0 });
      assert.deepEqual(data.summary.review, { include: 2, skip: 0, pendingInvalid: 2, pendingConfirmation: 2, pendingDuplicate: 1 });
      const rows = data.rows;
      assert.deepEqual(rows.map((item) => [item.ordinal, item.kind, item.review.defaultDecision, item.review.eligible]), [
        [0, 'ready', 'include', true], [1, 'ready', 'skip', false], [2, 'needs_confirmation', 'skip', false],
        [3, 'needs_confirmation', 'skip', false], [4, 'invalid', 'skip', false], [5, 'ready', 'include', true], [6, 'invalid', 'skip', false]]);
      assert.deepEqual(at(rows, 1).review.duplicate, { reason: 'in_file', firstOrdinal: 0 });
      assert.deepEqual(at(rows, 1).review.blockers, ['DUPLICATE_NOT_OVERRIDDEN']);
      assert.deepEqual(at(rows, 2).review.blockers, ['DIRECTION_REQUIRED']);
      assert.equal(at(rows, 2).review.effective.direction, null);
      assert.deepEqual(at(rows, 3).review.blockers, ['DIRECTION_REQUIRED', 'AMOUNT_REQUIRED']);
      assert.deepEqual(at(rows, 4).review.blockers, ['CORRECTION_REQUIRED']);
      assert.deepEqual(at(rows, 6).review.blockers, ['UNCORRECTABLE_PROBLEM']);
      assert.equal(JSON.stringify(data).includes(sourceKeyOf(tx(1))), false);
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    await check('导入审阅：逐行修正与决策原子生效、版本递增，中性与退款需显式选择', async () => {
      await patch(batch, 2, { version: 1, source: { sheet: '微信明细', row: 4 }, decision: 'include' }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IMPORT_ROW_NOT_ELIGIBLE'));
      assert.equal((await patch(batch, 2, { version: 1, source: { sheet: '微信明细', row: 4 },
        corrections: { direction: 'income', categoryId: categories.income }, decision: 'include' }).expect(200)).body.data.version, 2);
      await patch(batch, 3, { version: 2, source: { sheet: '微信明细', row: 5 }, corrections: { direction: 'income' }, decision: 'include' })
        .expect(409).expect((res) => assert.deepEqual(res.body.error.details.blockers, ['AMOUNT_REQUIRED']));
      await patch(batch, 3, { version: 2, source: { sheet: '微信明细', row: 5 }, corrections: { direction: 'income', amount: '5.00' },
        decision: 'include' }).expect(200);
      await patch(batch, 4, { version: 3, source: { sheet: '微信明细', row: 6 }, corrections: { amount: '0.01', direction: 'expense',
        occurredOn: '2026-01-02', merchant: '  修正商户 ', note: null }, decision: 'include' }).expect(200);
      await patch(batch, 0, { version: 4, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await patch(batch, 6, { version: 5, source: { sheet: '微信明细', row: 8 }, corrections: { amount: '1.00', direction: 'expense',
        occurredOn: '2026-01-02', merchant: null, note: null }, decision: 'include' }).expect(409);
      const data = await read(batch);
      assert.equal(data.version, 5);
      assert.deepEqual(data.summary.review, { include: 4, skip: 1, pendingInvalid: 1, pendingConfirmation: 0, pendingDuplicate: 1 });
      assert.deepEqual(at(data.rows, 2).review.effective, { amount: '12.30', direction: 'income', occurredOn: '2026-01-02',
        merchant: '示例商户', note: '午餐', categoryId: categories.income });
      assert.equal(at(data.rows, 3).review.effective.amount, '5.00');
      assert.equal(at(data.rows, 4).review.effective.merchant, '修正商户');
      assert.equal(at(data.rows, 0).review.decision, 'skip'); assert.equal(at(data.rows, 0).review.explicit, true);
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    await check('导入审阅：越权、伪造定位与分类、旧版本、非法修正和幂等重放均有明确返回', async () => {
      const body = { version: 5, source: { sheet: '微信明细', row: 3 }, duplicateOverride: true, decision: 'include' };
      await patch(batch, 1, body, { token: tokens[1] }).expect(404);
      await patch(batch, 99, body).expect(404);
      await patch(batch, 1, { ...body, source: { sheet: '微信明细', row: 2 } }).expect(400);
      await patch(batch, 1, { ...body, version: 4 }).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT'));
      await patch(batch, 1, { ...body, corrections: { categoryId: categories.foreign } }).expect(400)
        .expect((res) => assert.equal(res.body.error.code, 'CATEGORY_UNAVAILABLE'));
      await patch(batch, 1, { ...body, corrections: { categoryId: categories.income } }).expect(400);
      await patch(batch, 1, { ...body, corrections: { amount: '10000000000.00' } }).expect(400)
        .expect((res) => assert.equal(res.body.error.code, 'INVALID_AMOUNT'));
      await patch(batch, 1, { ...body, corrections: { occurredOn: '0999-12-31' } }).expect(400);
      await patch(batch, 1, { ...body, corrections: { note: 'n'.repeat(501) } }).expect(400);
      await patch(batch, 1, { ...body, userId: users[1].id }).expect(400);
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch } })).version, 5);
      const key = ledgerKey();
      const first = (await patch(batch, 1, body, { key }).expect(200)).body.data;
      assert.deepEqual((await patch(batch, 1, body, { key, target: peer }).expect(200)).body.data, first);
      await patch(batch, 1, { ...body, decision: 'skip' }, { key }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_CONFLICT'));
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch } })).version, 6);
      const stored = await prisma.importOperation.findMany({ where: { batchId: batch, operation: 'row_update' } });
      assert.equal(stored.length, 5);
      assert.ok(stored.every((operation) => !JSON.stringify(operation).includes(key)));
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    await check('导入审阅：跨实例并发修改同一版本只有一个胜出', async () => {
      const id = (await upload().expect(201)).body.data.id;
      const results = await Promise.all([0, 5].map((ordinal, index) => patch(id, ordinal,
        { version: 1, source: { sheet: '微信明细', row: ordinal + 2 }, decision: 'skip' }, { target: index ? peer : app })));
      assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
      const batchRow = await prisma.importBatch.findUnique({ where: { id } });
      assert.equal(batchRow.version, 2);
      assert.equal(await prisma.importRow.count({ where: { batchId: id, decision: 'skip' } }), 1);
      assert.equal(batchRow.summary.review.skip, 1);
    });

    await check('导入审阅：行操作事务故障整体回滚，原键重试只生效一次', async () => {
      const id = (await upload().expect(201)).body.data.id, key = ledgerKey();
      const body = { version: 1, source: { sheet: '微信明细', row: 2 }, decision: 'skip' };
      await instance.query(database, "CREATE TRIGGER import_row_failure BEFORE INSERT ON import_operations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected row failure'");
      try {
        await patch(id, 0, body, { key }).expect(503);
        const unchanged = await prisma.importBatch.findUnique({ where: { id } });
        assert.equal(unchanged.version, 1); assert.equal(unchanged.summary.review.skip, 0);
        assert.equal((await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: id, ordinal: 0 } } })).decision, null);
      } finally { await instance.query(database, 'DROP TRIGGER import_row_failure'); }
      assert.equal((await patch(id, 0, body, { key }).expect(200)).body.data.version, 2);
      assert.equal((await patch(id, 0, body, { key }).expect(200)).body.data.version, 2);
      assert.equal((await prisma.importBatch.findUnique({ where: { id } })).version, 2);
    });

    await check('来源证据：数据库拒绝无覆盖的同源二次写入，覆盖证据独立且账目删除不清除', async () => {
      const key = sourceKeyOf(tx(5)), evidence = (over) => ({ id: ledgerId(), userId: users[0].id, sourceType: 'wechat', sourceKey: key,
        occurrence: 0, entryId: ledgerId(), batchId: batch, override: false, createdAt: new Date(), ...over });
      const entry = (await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ amount: '12.30', direction: 'expense', occurredOn: '2026-01-02' }).expect(201)).body.data;
      await prisma.importSourceEvidence.create({ data: evidence({ entryId: entry.id }) });
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence() }), (error) => error.code === 'P2002');
      await assert.rejects(instance.query(database, `INSERT INTO import_source_evidences(id,user_id,source_type,source_key,occurrence,entry_id,batch_id,override,created_at)
        VALUES (?,?,?,?,1,?,?,false,NOW(3))`, [ledgerId(), users[0].id, 'wechat', key, ledgerId(), batch]), (error) => error.errno === 3819);
      await assert.rejects(instance.query(database, `INSERT INTO import_source_evidences(id,user_id,source_type,source_key,occurrence,entry_id,batch_id,override,created_at)
        VALUES (?,?,?,?,0,?,?,true,NOW(3))`, [ledgerId(), users[0].id, 'wechat', sourceKeyOf('fresh'), ledgerId(), batch]), (error) => error.errno === 3819);
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence({ occurrence: 1, override: true, entryId: entry.id }) }),
        (error) => error.code === 'P2002');
      await prisma.importSourceEvidence.create({ data: evidence({ occurrence: 1, override: true }) });
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence({ userId: users[1].id }) }));
      await request(app.getHttpServer()).delete(`/ledger/entries/${entry.id}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', String(entry.version)).expect(200);
      assert.equal(await prisma.ledgerEntry.count({ where: { id: entry.id } }), 0);
      assert.equal(await prisma.importSourceEvidence.count({ where: { sourceKey: key } }), 2);
      assert.equal(await prisma.importSourceEvidence.count({ where: { entryId: entry.id } }), 1);
    });

    await check('导入审阅：本人历史证据（含已删除账目）使再次导入标记重复，他人相同来源不受影响', async () => {
      const mine = await read((await upload().expect(201)).body.data.id);
      assert.deepEqual(mine.summary.duplicates, { inFile: 1, history: 1 });
      assert.deepEqual(at(mine.rows, 5).review.duplicate, { reason: 'history', firstOrdinal: null });
      assert.equal(at(mine.rows, 5).review.defaultDecision, 'skip');
      assert.equal(at(mine.rows, 0).review.duplicate, null);
      await patch(mine.id, 5, { version: 1, source: { sheet: '微信明细', row: 7 }, decision: 'include' }).expect(409);
      await patch(mine.id, 5, { version: 1, source: { sheet: '微信明细', row: 7 }, duplicateOverride: true, decision: 'include' }).expect(200);
      const theirs = await read((await upload(sample, tokens[1]).expect(201)).body.data.id, tokens[1]);
      assert.deepEqual(theirs.summary.duplicates, { inFile: 1, history: 0 });
      assert.equal(at(theirs.rows, 5).review.defaultDecision, 'include');
      assert.equal(await prisma.importSourceEvidence.count(), 2);
    });

    await check('导入审阅：全部跳过与空可入账集合如实计数，不伪装为可入账', async () => {
      const id = (await upload(file([row(7), row(8, { 1: '零钱提现', 4: '/' })])).expect(201)).body.data.id;
      await patch(id, 0, { version: 1, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await patch(id, 1, { version: 2, source: { sheet: '微信明细', row: 3 }, decision: 'skip' }).expect(200);
      const data = await read(id);
      assert.deepEqual(data.summary.review, { include: 0, skip: 2, pendingInvalid: 0, pendingConfirmation: 0, pendingDuplicate: 0 });
      assert.equal(data.confirmationAvailable, false);
    });

    await check('导入审阅：取消、到期与 #65 旧批次拒绝行操作，清理删除含修正的暂存', async () => {
      const cancelled = (await upload().expect(201)).body.data.id;
      await patch(cancelled, 4, { version: 1, source: { sheet: '微信明细', row: 6 }, corrections: { amount: '1.00' } }).expect(200);
      await request(app.getHttpServer()).post(`/imports/${cancelled}/cancel`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: 2 }).expect(201);
      await patch(cancelled, 0, { version: 3, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409);
      const expired = (await upload().expect(201)).body.data.id;
      await prisma.importBatch.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await patch(expired, 0, { version: 1, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409);
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: { in: [cancelled, expired] } } }), 0);
      const legacy = (await upload().expect(201)).body.data.id;
      // Shape written by the #65 service: no review columns and staging version 1.
      await instance.query(database, `UPDATE import_rows SET source_key=NULL, duplicate=NULL, duplicate_of=NULL WHERE batch_id=?`, [legacy]);
      await instance.query(database, `UPDATE import_batches SET summary=JSON_SET(JSON_REMOVE(summary,'$.review','$.duplicates'),'$.stagingVersion',1) WHERE id=?`, [legacy]);
      const old = await read(legacy);
      assert.equal(old.duplicateDetection, 'unavailable'); assert.equal(old.rows[0].review, undefined); assert.equal(old.rows[0].ordinal, 0);
      await patch(legacy, 0, { version: 1, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IMPORT_REVIEW_UNAVAILABLE'));
      await instance.query(database, 'INSERT INTO import_rows(batch_id,user_id,ordinal,data) VALUES (?,?,?,?)',
        [legacy, users[0].id, 100, JSON.stringify({ kind: 'ready' })]);
      assert.equal((await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: legacy, ordinal: 100 } } })).duplicateOverride, false);
    });
  } finally {
    await peer?.close(); await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
