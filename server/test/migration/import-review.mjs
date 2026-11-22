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
  const { ImportConfirmService } = await code('imports/import-confirm.service.js');
  const { sourceKeyOf } = await code('imports/import-review.js');
  const { zip, workbook, ROW } = await import('../imports/xlsx-fixture.ts');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'IMPORT_CONFIRM_ENABLED'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  delete process.env.IMPORT_CONFIRM_ENABLED;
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
    const activeEntry = async () => {
      const now = new Date();
      return prisma.ledgerEntry.create({ data: { id: ledgerId(), userId: users[0].id, amountMinor: 123n,
        direction: 'expense', occurredOn: new Date('2026-01-01T00:00:00Z'), createdAt: now, updatedAt: now } });
    };

    await check('导入删除兼容：清除批次回执和遗留暂存并保留来源证据', async () => {
      const batchId = ledgerId(), entryId = ledgerId(), evidenceId = ledgerId(), now = new Date();
      await prisma.importBatch.create({ data: { id: batchId, userId: users[0].id, state: 'confirmed', version: 2,
        createdAt: now, expiresAt: new Date(now.getTime() + 86400000) } });
      await prisma.ledgerEntry.create({ data: { id: entryId, userId: users[0].id, amountMinor: 123n,
        direction: 'expense', occurredOn: new Date('2026-01-01T00:00:00Z'), createdAt: now, updatedAt: now } });
      await prisma.importSourceEvidence.create({ data: { id: evidenceId, userId: users[0].id, sourceType: 'wechat',
        sourceKey: sourceKeyOf('synthetic-delete-fixture'), occurrence: 0, entryId, batchId, override: false, createdAt: now } });
      await prisma.importRow.create({ data: { batchId, userId: users[0].id, ordinal: 0, data: { private: 'fixture' } } });
      await prisma.importOperation.create({ data: { userId: users[0].id, operation: 'confirm', keyHash: 'e'.repeat(64),
        fingerprint: 'f'.repeat(64), batchId, resultVersion: 2, receipt: { private: 'fixture' },
        receiptExpiresAt: new Date(now.getTime() + 86400000) } });
      const deleteKey = ledgerKey();
      await instance.query(database, "CREATE TRIGGER fail_import_row_delete BEFORE DELETE ON import_rows FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'");
      try {
        await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
          .set('Idempotency-Key', deleteKey).set('X-Ledger-Version', '1').expect(503);
        assert.ok(await prisma.ledgerEntry.findUnique({ where: { id: entryId } }));
        assert.equal(await prisma.importRow.count({ where: { batchId } }), 1);
        assert.ok((await prisma.importOperation.findFirstOrThrow({ where: { batchId, operation: 'confirm' } })).receipt);
      } finally { await instance.query(database, 'DROP TRIGGER fail_import_row_delete'); }
      await instance.query(database, "CREATE TRIGGER fail_import_receipt_update BEFORE UPDATE ON import_operations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'");
      try {
        await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
          .set('Idempotency-Key', deleteKey).set('X-Ledger-Version', '1').expect(503);
        assert.ok(await prisma.ledgerEntry.findUnique({ where: { id: entryId } }));
        assert.equal(await prisma.importRow.count({ where: { batchId } }), 1);
        assert.ok((await prisma.importOperation.findFirstOrThrow({ where: { batchId, operation: 'confirm' } })).receipt);
      } finally { await instance.query(database, 'DROP TRIGGER fail_import_receipt_update'); }
      await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', deleteKey).set('X-Ledger-Version', '1').expect(200);
      assert.equal(await prisma.ledgerEntry.findUnique({ where: { id: entryId } }), null);
      assert.ok(await prisma.importSourceEvidence.findUnique({ where: { id: evidenceId } }));
      assert.equal(await prisma.importRow.count({ where: { batchId } }), 0);
      const operation = await prisma.importOperation.findFirstOrThrow({ where: { batchId, operation: 'confirm' } });
      assert.equal(operation.receipt, null); assert.equal(operation.receiptExpiresAt, null);
      await prisma.importOperation.deleteMany({ where: { batchId } });
      await prisma.importSourceEvidence.delete({ where: { id: evidenceId } });
      await prisma.importBatch.delete({ where: { id: batchId } });
    });

    await check('导入预览：全批次待核对分页覆盖首屏以外的异常，重叠只计一次', async () => {
      const normal = Array.from({ length: 21 }, (_, index) => row(index + 100));
      const records = [...normal, row(100, { 1: '零钱提现', 4: '/' }), row(130, { 7: '支付失败' })];
      const { id, version } = (await upload(file(records)).expect(201)).body.data;
      const get = (query, token = tokens[0], requestedVersion = version) => request(app.getHttpServer())
        .get(`/imports/${id}?version=${requestedVersion}&${query}`).set('Authorization', `Bearer ${token}`);
      const first = (await get('page=1&limit=20').expect(200)).body.data;
      assert.deepEqual(first.pagination, { page: 1, limit: 20, totalRows: 23, reviewRows: 2 });
      assert.deepEqual(first.rows.map(({ ordinal }) => ordinal), Array.from({ length: 20 }, (_, index) => index));
      const second = (await get('page=2&limit=20').expect(200)).body.data;
      assert.deepEqual(second.rows.map(({ ordinal }) => ordinal), [20, 21, 22]);
      assert.equal(second.rows[1].kind, 'needs_confirmation');
      assert.equal(second.rows[1].review.duplicate.reason, 'in_file');
      const filtered = (await get('page=1&limit=20&filter=review').expect(200)).body.data;
      assert.deepEqual(filtered.pagination, { page: 1, limit: 20, totalRows: 2, reviewRows: 2 });
      assert.deepEqual(filtered.rows.map(({ ordinal }) => ordinal), [21, 22]);
      const legacy = (await get('offset=20&limit=1').expect(200)).body.data;
      assert.equal(legacy.pagination, undefined);
      assert.equal(legacy.nextOffset, 21);
      const empty = (await upload(file(normal)).expect(201)).body.data;
      const emptyPage = (await request(app.getHttpServer()).get(`/imports/${empty.id}?version=${empty.version}&page=1&limit=20&filter=review`)
        .set('Authorization', `Bearer ${tokens[0]}`).expect(200)).body.data;
      assert.deepEqual(emptyPage.pagination, { page: 1, limit: 20, totalRows: 0, reviewRows: 0 });
      assert.deepEqual(emptyPage.rows, []);
      await get('page=1&limit=20&filter=review', tokens[1], version - 1).expect(404)
        .expect((res) => assert.equal(res.body.error.details, undefined));
      await get('page=1&limit=20&filter=review', tokens[0], version - 1).expect(409)
        .expect((res) => {
          assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT');
          assert.deepEqual(res.body.error.details, { currentVersion: version });
        });
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    let batch;
    await check('导入审阅：上传判重区分正常、异常、中性、退款与文件内重复，默认决策不写账', async () => {
      const created = (await upload().expect(201)).body.data; batch = created.id;
      assert.equal(created.duplicateDetection, 'complete'); assert.equal(created.confirmationAvailable, false);
      const data = await read(batch);
      assert.equal(data.summary.stagingVersion, 3);
      assert.deepEqual(data.summary.duplicates, { inFile: 1, history: 0 });
      assert.deepEqual(data.summary.review, {
        include: 2, skip: 0, pendingInvalid: 2, pendingConfirmation: 2, pendingDuplicate: 1,
        autoInclude: 2, userInclude: 0, pendingAuto: 0, pendingEdited: 0,
      });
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
      await patch(batch, 2, { version: 2, source: { sheet: '微信明细', row: 4 }, decision: 'include' }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IMPORT_ROW_NOT_ELIGIBLE'));
      assert.equal((await patch(batch, 2, { version: 2, source: { sheet: '微信明细', row: 4 },
        corrections: { direction: 'income', categoryId: categories.income }, decision: 'include' }).expect(200)).body.data.version, 3);
      await patch(batch, 3, { version: 3, source: { sheet: '微信明细', row: 5 }, corrections: { direction: 'income' }, decision: 'include' })
        .expect(409).expect((res) => assert.deepEqual(res.body.error.details.blockers, ['AMOUNT_REQUIRED']));
      await patch(batch, 3, { version: 3, source: { sheet: '微信明细', row: 5 }, corrections: { direction: 'income', amount: '5.00' },
        decision: 'include' }).expect(200);
      await patch(batch, 4, { version: 4, source: { sheet: '微信明细', row: 6 }, corrections: { amount: '0.01', direction: 'expense',
        occurredOn: '2026-01-02', merchant: '  修正商户 ', note: null }, decision: 'include' }).expect(200);
      await patch(batch, 0, { version: 5, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await patch(batch, 6, { version: 6, source: { sheet: '微信明细', row: 8 }, corrections: { amount: '1.00', direction: 'expense',
        occurredOn: '2026-01-02', merchant: null, note: null }, decision: 'include' }).expect(409);
      const data = await read(batch);
      assert.equal(data.version, 6);
      assert.deepEqual(data.selection, { count: 4, income: '17.30', expense: '12.31' });
      assert.deepEqual(data.summary.review, {
        include: 4, skip: 1, pendingInvalid: 1, pendingConfirmation: 0, pendingDuplicate: 1,
        autoInclude: 1, userInclude: 3, pendingAuto: 0, pendingEdited: 0,
      });
      assert.deepEqual(at(data.rows, 2).review.effective, { amount: '12.30', direction: 'income', occurredOn: '2026-01-02',
        merchant: '示例商户', note: '午餐', categoryId: categories.income });
      assert.equal(at(data.rows, 3).review.effective.amount, '5.00');
      assert.equal(at(data.rows, 4).review.effective.merchant, '修正商户');
      assert.equal(at(data.rows, 0).review.decision, 'skip'); assert.equal(at(data.rows, 0).review.explicit, true);
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    await check('导入审阅：越权、伪造定位与分类、旧版本、非法修正和幂等重放均有明确返回', async () => {
      const body = { version: 6, source: { sheet: '微信明细', row: 3 }, duplicateOverride: true, decision: 'include' };
      await patch(batch, 1, body, { token: tokens[1] }).expect(404);
      await patch(batch, 99, body).expect(404);
      await patch(batch, 1, { ...body, source: { sheet: '微信明细', row: 2 } }).expect(400);
      await patch(batch, 1, { ...body, version: 5 }).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT'));
      await patch(batch, 1, { ...body, corrections: { categoryId: categories.foreign } }).expect(400)
        .expect((res) => assert.equal(res.body.error.code, 'CATEGORY_UNAVAILABLE'));
      await patch(batch, 1, { ...body, corrections: { categoryId: categories.income } }).expect(400);
      await patch(batch, 1, { ...body, corrections: { amount: '10000000000.00' } }).expect(400)
        .expect((res) => assert.equal(res.body.error.code, 'INVALID_AMOUNT'));
      await patch(batch, 1, { ...body, corrections: { occurredOn: '0999-12-31' } }).expect(400);
      await patch(batch, 1, { ...body, corrections: { note: 'n'.repeat(501) } }).expect(400);
      await patch(batch, 1, { ...body, userId: users[1].id }).expect(400);
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch } })).version, 6);
      const key = ledgerKey();
      const first = (await patch(batch, 1, body, { key }).expect(200)).body.data;
      assert.deepEqual((await patch(batch, 1, body, { key, target: peer }).expect(200)).body.data, first);
      await patch(batch, 1, { ...body, decision: 'skip' }, { key }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_CONFLICT'));
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch } })).version, 7);
      const stored = await prisma.importOperation.findMany({ where: { batchId: batch, operation: 'row_update' } });
      assert.equal(stored.length, 5);
      assert.ok(stored.every((operation) => !JSON.stringify(operation).includes(key)));
      assert.deepEqual(await counts(), { entries: 0, evidences: 0 });
    });

    await check('导入审阅：跨实例并发修改同一版本只有一个胜出', async () => {
      const id = (await upload().expect(201)).body.data.id;
      const results = await Promise.all([0, 5].map((ordinal, index) => patch(id, ordinal,
        { version: 2, source: { sheet: '微信明细', row: ordinal + 2 }, decision: 'skip' }, { target: index ? peer : app })));
      assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
      const batchRow = await prisma.importBatch.findUnique({ where: { id } });
      assert.equal(batchRow.version, 3);
      assert.equal(await prisma.importRow.count({ where: { batchId: id, decision: 'skip' } }), 1);
      assert.equal(batchRow.summary.review.skip, 1);
    });

    await check('导入审阅：行操作事务故障整体回滚，原键重试只生效一次', async () => {
      const id = (await upload().expect(201)).body.data.id, key = ledgerKey();
      const body = { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' };
      await instance.query(database, "CREATE TRIGGER import_row_failure BEFORE INSERT ON import_operations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected row failure'");
      try {
        await patch(id, 0, body, { key }).expect(503);
        const unchanged = await prisma.importBatch.findUnique({ where: { id } });
        assert.equal(unchanged.version, 2); assert.equal(unchanged.summary.review.skip, 0);
        assert.equal((await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: id, ordinal: 0 } } })).decision, 'include');
      } finally { await instance.query(database, 'DROP TRIGGER import_row_failure'); }
      assert.equal((await patch(id, 0, body, { key }).expect(200)).body.data.version, 3);
      assert.equal((await patch(id, 0, body, { key }).expect(200)).body.data.version, 3);
      assert.equal((await prisma.importBatch.findUnique({ where: { id } })).version, 3);
    });

    await check('来源证据：数据库拒绝无覆盖的同源二次写入，覆盖证据独立且账目删除不清除', async () => {
      const key = sourceKeyOf(tx(5)), evidence = (over) => ({ id: ledgerId(), userId: users[0].id, sourceType: 'wechat', sourceKey: key,
        occurrence: 0, entryId: ledgerId(), batchId: batch, override: false, createdAt: new Date(), ...over });
      const raw = (source, occurrence, previous, override) => instance.query(database, `INSERT INTO import_source_evidences
        (id,user_id,source_type,source_key,occurrence,previous_occurrence,entry_id,batch_id,override,created_at) VALUES (?,?,?,?,?,?,?,?,?,NOW(3))`,
      [ledgerId(), users[0].id, 'wechat', source, occurrence, previous, ledgerId(), batch, override]);
      const entry = (await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ amount: '12.30', direction: 'expense', occurredOn: '2026-01-02' }).expect(201)).body.data;
      await prisma.importSourceEvidence.create({ data: evidence({ entryId: entry.id }) });
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence() }), (error) => error.code === 'P2002');
      await assert.rejects(raw(key, 1, 0, false), (error) => error.errno === 3819);
      await assert.rejects(raw(key, 1, null, true), (error) => error.errno === 3819);
      await assert.rejects(raw(key, 2, 0, true), (error) => error.errno === 3819);
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence({ occurrence: 1, previousOccurrence: 0, override: true, entryId: entry.id }) }),
        (error) => error.code === 'P2002');
      const secondEntry = await activeEntry();
      await prisma.importSourceEvidence.create({ data: evidence({ occurrence: 1, previousOccurrence: 0, override: true, entryId: secondEntry.id }) });
      await assert.rejects(prisma.importSourceEvidence.create({ data: evidence({ userId: users[1].id }) }));
      // Override evidence first (e.g. the first in-file row skipped, a later one overridden): a later non-override write still fails.
      const overrideFirst = sourceKeyOf('override-first');
      await raw(overrideFirst, 0, null, true);
      await assert.rejects(raw(overrideFirst, 0, null, false), (error) => error.errno === 1062);
      // Out of order or gapped chains are rejected; nothing can start at occurrence > 0.
      const ordered = sourceKeyOf('ordered');
      await assert.rejects(raw(ordered, 1, 0, true), (error) => error.errno === 1452);
      await raw(ordered, 0, null, false);
      await assert.rejects(raw(ordered, 2, 1, true), (error) => error.errno === 1452);
      await raw(ordered, 1, 0, true);
      await raw(ordered, 2, 1, true);
      await assert.rejects(instance.query(database, 'DELETE FROM import_source_evidences WHERE source_key=? AND occurrence=0', [ordered]),
        (error) => error.errno === 1451);
      // Cross-instance, cross-batch: an override and a non-override first write of one source; exactly one commits.
      const second = (await upload().expect(201)).body.data.id;
      for (const [source, first] of [[sourceKeyOf('race-a'), true], [sourceKeyOf('race-b'), false]]) {
        const write = (client, batchId, override) => client.$transaction(async (t) => {
          await t.importSourceEvidence.create({ data: evidence({ sourceKey: source, batchId, override }) });
          await new Promise((done) => setTimeout(done, 200));
        });
        const results = await Promise.allSettled([write(prisma, batch, first), write(peer.get(PrismaService), second, !first)]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(await prisma.importSourceEvidence.count({ where: { sourceKey: source } }), 1);
      }
      await request(app.getHttpServer()).delete(`/ledger/entries/${entry.id}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', String(entry.version)).expect(200);
      assert.equal(await prisma.ledgerEntry.count({ where: { id: entry.id } }), 0);
      assert.equal(await prisma.importSourceEvidence.count({ where: { sourceKey: key } }), 2);
      assert.equal(await prisma.importSourceEvidence.count({ where: { entryId: entry.id } }), 1);
    });

    await check('导入审阅：同源仍有活动账目时标记历史重复，他人相同来源不受影响', async () => {
      const mine = await read((await upload().expect(201)).body.data.id);
      assert.deepEqual(mine.summary.duplicates, { inFile: 1, history: 1 });
      assert.deepEqual(at(mine.rows, 5).review.duplicate, { reason: 'history', firstOrdinal: null });
      assert.equal(at(mine.rows, 5).review.defaultDecision, 'skip');
      assert.equal(at(mine.rows, 0).review.duplicate, null);
      await patch(mine.id, 5, { version: 2, source: { sheet: '微信明细', row: 7 }, decision: 'include' }).expect(409);
      await patch(mine.id, 5, { version: 2, source: { sheet: '微信明细', row: 7 }, duplicateOverride: true, decision: 'include' }).expect(200);
      const theirs = await read((await upload(sample, tokens[1]).expect(201)).body.data.id, tokens[1]);
      assert.deepEqual(theirs.summary.duplicates, { inFile: 1, history: 0 });
      assert.equal(at(theirs.rows, 5).review.defaultDecision, 'include');
      assert.equal(await prisma.importSourceEvidence.count({ where: { sourceKey: sourceKeyOf(tx(5)) } }), 2);
    });

    await check('导入审阅：单号单元格含公式或非法类型时不参与判重，后续同单号正常行不被误标', async () => {
      const id = (await upload(file([row(9, { 8: { value: tx(9), type: 'str', formula: 'A1' } }), row(9),
        row(10, { 8: { value: tx(10), type: 'b' } }), row(10)])).expect(201)).body.data.id;
      const data = await read(id);
      assert.deepEqual(data.summary.duplicates, { inFile: 0, history: 0 });
      for (const ordinal of [0, 2]) assert.ok(at(data.rows, ordinal).review.blockers.includes('SOURCE_ID_INVALID'));
      for (const ordinal of [1, 3]) assert.deepEqual([at(data.rows, ordinal).review.duplicate, at(data.rows, ordinal).review.defaultDecision], [null, 'include']);
    });

    await check('导入审阅：同一来源既有历史又在文件内重复时，首行为 history、后续行为 in_file，计数不重叠', async () => {
      const entry = await activeEntry();
      await prisma.importSourceEvidence.create({ data: { id: ledgerId(), userId: users[0].id, sourceType: 'wechat', sourceKey: sourceKeyOf(tx(11)),
        occurrence: 0, entryId: entry.id, batchId: batch, override: false, createdAt: new Date() } });
      const data = await read((await upload(file([row(12), row(11), row(11), row(11)])).expect(201)).body.data.id);
      assert.deepEqual(data.summary.duplicates, { inFile: 2, history: 1 });
      assert.deepEqual(data.rows.map((item) => item.review.duplicate), [null, { reason: 'history', firstOrdinal: null },
        { reason: 'in_file', firstOrdinal: 1 }, { reason: 'in_file', firstOrdinal: 1 }]);
      assert.equal(data.summary.review.pendingDuplicate, 3);
    });

    await check('导入审阅：已选分类被删除后预览显示不可入账，再次入账被拒、改为不入账可行', async () => {
      const id = (await upload(file([row(13)])).expect(201)).body.data.id, source = { sheet: '微信明细', row: 2 };
      const category = (await request(app.getHttpServer()).post('/categories').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ name: '临时', icon: 'food', direction: 'expense' }).expect(201)).body.data;
      await patch(id, 0, { version: 2, source, corrections: { categoryId: category.id }, decision: 'include' }).expect(200);
      assert.deepEqual((await read(id)).rows[0].review.blockers, []);
      await request(app.getHttpServer()).delete(`/categories/${category.id}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).expect(200);
      const row0 = (await read(id)).rows[0].review;
      assert.deepEqual([row0.decision, row0.eligible, row0.blockers], ['include', false, ['CATEGORY_UNAVAILABLE']]);
      assert.equal((await patch(id, 0, { version: 3, source, decision: 'include' }).expect(400)).body.error.code, 'CATEGORY_UNAVAILABLE');
      await patch(id, 0, { version: 3, source, decision: 'skip' }).expect(200);
      await patch(id, 0, { version: 4, source, corrections: { categoryId: null }, decision: 'include' }).expect(200);
      assert.deepEqual((await read(id)).rows[0].review.blockers, []);
    });

    await check('导入审阅：全部跳过与空可入账集合如实计数，不伪装为可入账', async () => {
      const id = (await upload(file([row(7), row(8, { 1: '零钱提现', 4: '/' })])).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await patch(id, 1, { version: 3, source: { sheet: '微信明细', row: 3 }, decision: 'skip' }).expect(200);
      const data = await read(id);
      assert.deepEqual(data.summary.review, {
        include: 0, skip: 2, pendingInvalid: 0, pendingConfirmation: 0, pendingDuplicate: 0,
        autoInclude: 0, userInclude: 0, pendingAuto: 0, pendingEdited: 0,
      });
      assert.equal(data.confirmationAvailable, false);
    });

    await check('导入审阅：取消、到期与 #65 旧批次拒绝行操作，清理删除含修正的暂存', async () => {
      const cancelled = (await upload().expect(201)).body.data.id;
      await patch(cancelled, 4, { version: 2, source: { sheet: '微信明细', row: 6 }, corrections: { amount: '1.00' } }).expect(200);
      await request(app.getHttpServer()).post(`/imports/${cancelled}/cancel`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: 3 }).expect(201);
      await patch(cancelled, 0, { version: 4, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409);
      const expired = (await upload().expect(201)).body.data.id;
      await prisma.importBatch.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await patch(expired, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409);
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: { in: [cancelled, expired] } } }), 0);
      const legacy = (await upload().expect(201)).body.data.id;
      // Shape written by the #65 service: no review columns and staging version 1.
      await instance.query(database, `UPDATE import_rows SET source_key=NULL, duplicate=NULL, duplicate_of=NULL WHERE batch_id=?`, [legacy]);
      await instance.query(database, `UPDATE import_batches SET summary=JSON_SET(JSON_REMOVE(summary,'$.review','$.duplicates'),'$.stagingVersion',1) WHERE id=?`, [legacy]);
      const old = await read(legacy);
      assert.equal(old.duplicateDetection, 'unavailable'); assert.equal(old.rows[0].review, undefined); assert.equal(old.rows[0].ordinal, 0);
      await patch(legacy, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(409)
        .expect((res) => assert.equal(res.body.error.code, 'IMPORT_REVIEW_UNAVAILABLE'));
      await instance.query(database, 'INSERT INTO import_rows(batch_id,user_id,ordinal,data) VALUES (?,?,?,?)',
        [legacy, users[0].id, 100, JSON.stringify({ kind: 'ready' })]);
      assert.equal((await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: legacy, ordinal: 100 } } })).duplicateOverride, false);
    });
    const confirm = (batchId, version, key = ledgerKey(), token = tokens[0], target = app) => request(target.getHttpServer())
      .post(`/imports/${batchId}/confirm`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ version });
    await check('确认开关默认关闭，关闭时不写账', async () => {
      const id = (await upload(file([row(91)])).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const before = await counts();
      delete process.env.IMPORT_CONFIRM_ENABLED;
      await confirm(id, 3).expect(503);
      assert.deepEqual(await counts(), before);
    });
    process.env.IMPORT_CONFIRM_ENABLED = 'true';
    await check('确认：明确决策、事务写入、重放、删除与再次导入', async () => {
      const unresolved = (await upload(file([row(92, { 1: '零钱提现', 4: '/' })])).expect(201)).body.data;
      await confirm(unresolved.id, unresolved.version).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_DECISION_REQUIRED'));
      const id = (await upload(file([row(92), row(93)])).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      await patch(id, 1, { version: 3, source: { sheet: '微信明细', row: 3 }, decision: 'include' }).expect(200);
      await confirm(id, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT'));
      await confirm(id, 4, ledgerKey(), tokens[1]).expect(404);
      const count = async (token) => (await request(app.getHttpServer()).get('/imports/confirmed-count')
        .set('Authorization', `Bearer ${token}`).expect(200)).body.data.count;
      const ownerCount = await count(tokens[0]), otherCount = await count(tokens[1]);
      const key = ledgerKey(), response = await confirm(id, 4, key).expect(201), receipt = response.body.data;
      assert.equal(receipt.entries.length, 2);
      assert.deepEqual((await confirm(id, 4, key).expect(201)).body.data, receipt);
      assert.equal(await count(tokens[0]), ownerCount + 1);
      assert.equal(await count(tokens[1]), otherCount);
      process.env.IMPORT_CONFIRM_ENABLED = 'false';
      try {
        assert.deepEqual((await confirm(id, 4, key).expect(201)).body.data, receipt);
        await confirm(id, 4).expect(503);
      } finally { process.env.IMPORT_CONFIRM_ENABLED = 'true'; }
      await confirm(id, 3, key).expect(409).expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_CONFLICT'));
      assert.equal(await prisma.importRow.count({ where: { batchId: id } }), 0);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 2);
      const entryId = receipt.entries[0].entryId;
      const audit = await prisma.ledgerAudit.findFirstOrThrow({ where: { entryId, operation: 'create' } });
      assert.equal(audit.source, 'wechat');
      const detail = (await request(app.getHttpServer()).get(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`).expect(200)).body.data;
      // #51：真实导入确认写入的账目来源为 wechat，且没有餐饮场景。
      assert.equal(detail.source, 'wechat');
      assert.equal(detail.scene, null);
      const nextDay = new Date(Date.parse(`${detail.occurredOn}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
      const listed = (await request(app.getHttpServer()).get(`/ledger/entries?from=${detail.occurredOn}&to=${nextDay}`)
        .set('Authorization', `Bearer ${tokens[0]}`).expect(200)).body.data;
      assert.ok(listed.items.some((entry) => entry.id === entryId));
      await request(app.getHttpServer()).patch(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ version: 1, note: '已修改' }).expect(200);
      const editedDetail = (await request(app.getHttpServer()).get(`/ledger/entries/${entryId}`)
        .set('Authorization', `Bearer ${tokens[0]}`).expect(200)).body.data;
      assert.equal(editedDetail.note, '已修改');
      assert.equal(editedDetail.source, 'wechat');
      assert.deepEqual((await confirm(id, 4, key).expect(201)).body.data, receipt);
      await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '2').expect(200);
      await confirm(id, 4, key).expect(409).expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 2);
      const next = (await upload(file([row(92)])).expect(201)).body.data;
      assert.equal((await read(next.id)).rows[0].review.duplicate, null);
      const reimported = (await confirm(next.id, next.version).expect(201)).body.data.entries[0];
      assert.notEqual(reimported.entryId, entryId);
      assert.equal(reimported.evidenceId, receipt.entries[0].evidenceId);
      await confirm(id, 4, key).expect(409).expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
    });
    await check('确认：空选择、来源并发与故障回滚', async () => {
      const skipped = (await upload(file([row(94)])).expect(201)).body.data.id;
      await patch(skipped, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await confirm(skipped, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_NOTHING_SELECTED'));
      const a = (await upload(file([row(95)])).expect(201)).body.data.id;
      const b = (await upload(file([row(95)])).expect(201)).body.data.id;
      for (const id of [a, b]) await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const results = await Promise.all([confirm(a, 3), confirm(b, 3, ledgerKey(), tokens[0], peer)]);
      assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
      const fail = (await upload(file([row(96)])).expect(201)).body.data.id;
      await patch(fail, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const key = ledgerKey(), before = await counts();
      await instance.query(database, "CREATE TRIGGER fail_confirm_evidence BEFORE INSERT ON import_source_evidences FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'");
      try { await confirm(fail, 3, key).expect(503); } finally { await instance.query(database, 'DROP TRIGGER fail_confirm_evidence'); }
      assert.deepEqual(await counts(), before);
      assert.equal((await prisma.importBatch.findUniqueOrThrow({ where: { id: fail } })).state, 'preview_ready');
      await confirm(fail, 3, key).expect(201);
    });
    await check('确认：暂存或预览回执清理失败时整批回滚并原键重试', async () => {
      for (const [suffix, table, action] of [['rows', 'import_rows', 'DELETE'], ['receipt', 'import_operations', 'UPDATE']]) {
        const id = (await upload(file([row(suffix === 'rows' ? 104 : 105)])).expect(201)).body.data.id;
        await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
        await prisma.importOperation.updateMany({ where: { batchId: id, operation: 'upload' }, data: { receipt: { private: 'fixture' } } });
        const key = ledgerKey(), before = await counts();
        await instance.query(database, `CREATE TRIGGER fail_confirm_${suffix} BEFORE ${action} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'`);
        try { await confirm(id, 3, key).expect(503); } finally { await instance.query(database, `DROP TRIGGER fail_confirm_${suffix}`); }
        assert.deepEqual(await counts(), before);
        assert.equal(await prisma.importRow.count({ where: { batchId: id } }), 1);
        assert.ok((await prisma.importOperation.findFirstOrThrow({ where: { batchId: id, operation: 'upload' } })).receipt);
        assert.equal((await prisma.importBatch.findUniqueOrThrow({ where: { id } })).state, 'preview_ready');
        await confirm(id, 3, key).expect(201);
        assert.equal((await prisma.importOperation.findFirstOrThrow({ where: { batchId: id, operation: 'upload' } })).receipt, null);
      }
    });
    await check('确认：重新校验持久化修正值，即使暂存被污染也拒绝写入', async () => {
      for (const [index, corrections] of [[106, { amountMinor: '0' }], [107, { amountMinor: '1000000000000' }],
        [108, { direction: 'other' }], [109, { occurredOn: '2026-02-30' }]]) {
        const id = (await upload(file([row(index)])).expect(201)).body.data.id;
        await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
        await prisma.importRow.update({ where: { batchId_ordinal: { batchId: id, ordinal: 0 } }, data: { corrections } });
        const before = await counts();
        await confirm(id, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_ROW_NOT_ELIGIBLE'));
        assert.deepEqual(await counts(), before);
      }
    });
    await check('确认：暂存行缺失或序号不连续时拒绝部分入账', async () => {
      const id = (await upload(file([row(114), row(115)])).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      await patch(id, 1, { version: 3, source: { sheet: '微信明细', row: 3 }, decision: 'include' }).expect(200);
      await prisma.importRow.delete({ where: { batchId_ordinal: { batchId: id, ordinal: 1 } } });
      const before = await counts();
      await confirm(id, 4).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_ROW_NOT_ELIGIBLE'));
      assert.deepEqual(await counts(), before);
      assert.equal((await prisma.importBatch.findUniqueOrThrow({ where: { id } })).state, 'preview_ready');
    });
    await check('确认：覆盖证据阻止同源无覆盖写入，删除后允许新批次重新入账', async () => {
      const covered = (await upload(file([row(98), row(98)])).expect(201)).body.data.id;
      const plain = (await upload(file([row(98)])).expect(201)).body.data.id;
      await patch(covered, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'skip' }).expect(200);
      await patch(covered, 1, { version: 3, source: { sheet: '微信明细', row: 3 }, duplicateOverride: true, decision: 'include' }).expect(200);
      await patch(plain, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const result = (await confirm(covered, 4).expect(201)).body.data;
      assert.equal(result.entries[0].override, true);
      const evidence = await prisma.importSourceEvidence.findUniqueOrThrow({ where: { id: result.entries[0].evidenceId } });
      assert.equal(evidence.occurrence, 0); assert.equal(evidence.override, true);
      await confirm(plain, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_SOURCE_CONFLICT'));
      await request(app.getHttpServer()).delete(`/ledger/entries/${result.entries[0].entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '1').expect(200);
      assert.ok(await prisma.importSourceEvidence.findUnique({ where: { id: evidence.id } }));
      const again = (await upload(file([row(98)])).expect(201)).body.data;
      assert.equal((await read(again.id)).rows[0].review.duplicate, null);
      const restored = (await confirm(again.id, again.version).expect(201)).body.data.entries[0];
      assert.equal(restored.evidenceId, evidence.id);
    });
    await check('确认：文件内同源显式覆盖形成连续证据链', async () => {
      const id = (await upload(file([row(99), row(99)])).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      await patch(id, 1, { version: 3, source: { sheet: '微信明细', row: 3 }, duplicateOverride: true, decision: 'include' }).expect(200);
      const receipt = (await confirm(id, 4).expect(201)).body.data;
      const evidence = await prisma.importSourceEvidence.findMany({ where: { batchId: id }, orderBy: { occurrence: 'asc' } });
      assert.deepEqual(evidence.map((item) => [item.occurrence, item.previousOccurrence, item.override]), [[0, null, false], [1, 0, true]]);
      assert.deepEqual(receipt.entries.map((item) => item.override), [false, true]);

      const remove = (entryId) => request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`)
        .set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '1').expect(200);
      const overrideSource = { sheet: '微信明细', row: 2 };
      await remove(receipt.entries[1].entryId);
      const duplicate = (await upload(file([row(99)])).expect(201)).body.data;
      assert.equal((await read(duplicate.id)).rows[0].review.duplicate.reason, 'history');
      const override = (await patch(duplicate.id, 0, { version: duplicate.version, source: overrideSource,
        duplicateOverride: true, decision: 'include' }).expect(200)).body.data;
      const appended = (await confirm(duplicate.id, override.version).expect(201)).body.data.entries[0];
      const appendedEvidence = await prisma.importSourceEvidence.findUniqueOrThrow({ where: { id: appended.evidenceId } });
      assert.deepEqual([appendedEvidence.occurrence, appendedEvidence.previousOccurrence], [2, 1]);

      await remove(receipt.entries[0].entryId);
      await remove(appended.entryId);
      const fresh = (await upload(file([row(99), row(99)])).expect(201)).body.data;
      assert.deepEqual((await read(fresh.id)).summary.duplicates, { inFile: 1, history: 0 });
      const reviewed = (await patch(fresh.id, 1, { version: fresh.version, source: { ...overrideSource, row: 3 },
        duplicateOverride: true, decision: 'include' }).expect(200)).body.data;
      const restored = (await confirm(fresh.id, reviewed.version).expect(201)).body.data.entries;
      assert.equal(restored[0].evidenceId, evidence[0].id);
      const restoredEvidence = await prisma.importSourceEvidence.findUniqueOrThrow({ where: { id: restored[1].evidenceId } });
      assert.deepEqual([restoredEvidence.occurrence, restoredEvidence.previousOccurrence, restoredEvidence.override], [3, 2, true]);
    });
    await check('确认：同键跨实例并发、期限与重新启动后的原键重放', async () => {
      const id = (await upload(file([row(100)])).expect(201)).body.data.id, key = ledgerKey();
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const outcomes = await Promise.all([confirm(id, 3, key), confirm(id, 3, key, tokens[0], peer)]);
      assert.ok(outcomes.some((res) => res.status === 201));
      assert.ok(outcomes.every((res) => [201, 409].includes(res.status)));
      const receipt = (await confirm(id, 3, key).expect(201)).body.data;
      const op = await prisma.importOperation.findFirstOrThrow({ where: { batchId: id, operation: 'confirm' } });
      assert.ok(op.receiptExpiresAt.getTime() - Date.now() >= 86400000);
      await app.get(ImportCleanupService).run();
      assert.deepEqual((await confirm(id, 3, key).expect(201)).body.data, receipt);
      await peer.close(); peer = await open();
      assert.deepEqual((await confirm(id, 3, key, tokens[0], peer).expect(201)).body.data, receipt);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 1);
    });
    await check('确认：提交后响应丢失，另一实例原键恢复', async () => {
      const id = (await upload(file([row(113)])).expect(201)).body.data.id, key = ledgerKey();
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const service = app.get(ImportConfirmService), original = service.confirm;
      service.confirm = async function (...args) { await original.apply(this, args); throw new Error('synthetic response loss'); };
      try { await confirm(id, 3, key).expect(500); } finally { service.confirm = original; }
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 1);
      const result = (await confirm(id, 3, key, tokens[0], peer).expect(201)).body.data;
      assert.equal(result.entries.length, 1);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 1);
    });
    await check('确认：分类删除、会话撤销和过期批次不可写入', async () => {
      const id = (await upload(file([row(101)])).expect(201)).body.data.id;
      const category = (await request(app.getHttpServer()).post('/categories').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ name: '确认临时分类', icon: 'food', direction: 'expense' }).expect(201)).body.data;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, corrections: { categoryId: category.id }, decision: 'include' }).expect(200);
      await request(app.getHttpServer()).delete(`/categories/${category.id}`).set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).expect(200);
      await confirm(id, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'CATEGORY_UNAVAILABLE'));
      await prisma.importBatch.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await confirm(id, 3).expect(409).expect((res) => assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT'));
      const revoked = (await upload(file([row(102)]), tokens[1]).expect(201)).body.data.id;
      await patch(revoked, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }, { token: tokens[1] }).expect(200);
      await prisma.authSession.updateMany({ where: { userId: users[1].id }, data: { revokedAt: new Date() } });
      await confirm(revoked, 3, ledgerKey(), tokens[1]).expect(401);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: revoked } }), 0);
    });
    await check('确认：分类删除竞态不能提交失效分类账目', async () => {
      const id = (await upload(file([row(110)])).expect(201)).body.data.id;
      const category = (await request(app.getHttpServer()).post('/categories').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', ledgerKey()).send({ name: '确认并发分类', icon: 'food', direction: 'expense' }).expect(201)).body.data;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, corrections: { categoryId: category.id }, decision: 'include' }).expect(200);
      const [created, deleted] = await Promise.all([confirm(id, 3), request(peer.getHttpServer()).delete(`/categories/${category.id}`)
        .set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', ledgerKey())]);
      assert.ok([201, 409, 503].includes(created.status)); assert.ok([200, 409, 503].includes(deleted.status));
      assert.ok(created.status === 201 || deleted.status === 200, '竞态至少一个操作必须成功');
      const evidence = await prisma.importSourceEvidence.findMany({ where: { batchId: id } });
      const categoryAfter = await prisma.category.findUnique({ where: { id: category.id } });
      if (created.status === 201) { assert.equal(evidence.length, 1); assert.ok(categoryAfter); assert.notEqual(deleted.status, 200); }
      if (deleted.status === 200) { assert.equal(evidence.length, 0); assert.notEqual(created.status, 201); }
    });
    await check('确认：禁用用户不能提交批次', async () => {
      const token = (await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
        .send({ account: users[1].account, password }).expect(200)).body.data.token;
      const id = (await upload(file([row(111)]), token).expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }, { token }).expect(200);
      await prisma.user.update({ where: { id: users[1].id }, data: { enabled: false } });
      try { await confirm(id, 3, ledgerKey(), token).expect(401); }
      finally { await prisma.user.update({ where: { id: users[1].id }, data: { enabled: true } }); }
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 0);
    });
    await check('确认：回执损坏时不能冒充成功或重新执行', async () => {
      const id = (await upload(file([row(112)])).expect(201)).body.data.id, key = ledgerKey();
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const original = (await confirm(id, 3, key).expect(201)).body.data;
      const before = await counts();
      for (const invalid of [{ id, version: 3, entries: [] }, { ...original, extra: 'not allowed' },
        { ...original, entries: [{ ...original.entries[0], extra: 'not allowed' }] }]) {
        await prisma.importOperation.updateMany({ where: { batchId: id, operation: 'confirm' }, data: { receipt: invalid } });
        await confirm(id, 3, key).expect(409).expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
        assert.deepEqual(await counts(), before);
      }
    });
    await check('确认：临近预览到期，原上传键跨清理及重启不恢复暂存', async () => {
      const bytes = file([row(117)]), uploadKey = ledgerKey(), confirmKey = ledgerKey();
      const replayUpload = (target = app) => request(target.getHttpServer()).post('/imports').set('Authorization', `Bearer ${tokens[0]}`)
        .set('Idempotency-Key', uploadKey).set('Content-Type', mime).send(bytes);
      const id = (await replayUpload().expect(201)).body.data.id;
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      await prisma.importBatch.update({ where: { id }, data: { expiresAt: new Date(Date.now() + 10000) } });
      const result = (await confirm(id, 3, confirmKey).expect(201)).body.data;
      await prisma.importBatch.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: id } }), 0);
      assert.deepEqual((await confirm(id, 3, confirmKey).expect(201)).body.data, result);
      const current = (await replayUpload().expect(201)).body.data;
      assert.equal(current.id, id); assert.equal(current.state, 'confirmed');
      await prisma.importOperation.updateMany({ where: { batchId: id, operation: 'confirm' }, data: { receiptExpiresAt: new Date(Date.now() - 1000) } });
      await app.get(ImportCleanupService).run();
      await peer.close(); peer = await open();
      assert.equal((await replayUpload(peer).expect(201)).body.data.state, 'confirmed');
      assert.equal(await prisma.importRow.count({ where: { batchId: id } }), 0);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 1);
      await confirm(id, 3, confirmKey, tokens[0], peer).expect(409)
        .expect((response) => assert.equal(response.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
    });
    await check('确认重放、删除与回执清理并发，最终无重复及无完整回执', async () => {
      const id = (await upload(file([row(116)])).expect(201)).body.data.id, confirmKey = ledgerKey(), deleteKey = ledgerKey();
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      const receipt = (await confirm(id, 3, confirmKey).expect(201)).body.data, entryId = receipt.entries[0].entryId;
      await prisma.importOperation.updateMany({ where: { batchId: id, operation: 'confirm' }, data: { receiptExpiresAt: new Date(Date.now() - 1000) } });
      const [replayed, deleted] = await Promise.all([
        confirm(id, 3, confirmKey, tokens[0], peer),
        request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`).set('Authorization', `Bearer ${tokens[0]}`)
          .set('Idempotency-Key', deleteKey).set('X-Ledger-Version', '1'),
        app.get(ImportCleanupService).run(),
      ]);
      assert.ok([201, 409, 503].includes(replayed.status));
      assert.ok([200, 409, 503].includes(deleted.status));
      if (deleted.status !== 200) await request(app.getHttpServer()).delete(`/ledger/entries/${entryId}`)
        .set('Authorization', `Bearer ${tokens[0]}`).set('Idempotency-Key', deleteKey).set('X-Ledger-Version', '1').expect(200);
      assert.equal(await prisma.ledgerEntry.findUnique({ where: { id: entryId } }), null);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 1);
      assert.equal((await prisma.importOperation.findFirstOrThrow({ where: { batchId: id, operation: 'confirm' } })).receipt, null);
      await confirm(id, 3, confirmKey).expect(409).expect((response) => assert.equal(response.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
    });
    await check('确认：一万条明确决策在事务预算内入账', async () => {
      const id = (await upload(file([row(103)])).expect(201)).body.data.id;
      const original = await prisma.importRow.findFirstOrThrow({ where: { batchId: id } });
      await prisma.importBatch.update({ where: { id }, data: { summary: { total: 10000, stagingVersion: 2 } } });
      await prisma.importRow.deleteMany({ where: { batchId: id } });
      for (let offset = 0; offset < 10000; offset += 200) {
        await prisma.importRow.createMany({ data: Array.from({ length: 200 }, (_, index) => ({
          batchId: id, userId: users[0].id, ordinal: offset + index, data: original.data,
          sourceKey: sourceKeyOf(`load-test-${offset + index}`), decision: 'include',
        })) });
      }
      const started = Date.now(), result = (await confirm(id, 2).expect(201)).body.data;
      assert.equal(result.entries.length, 10000);
      assert.equal(await prisma.importSourceEvidence.count({ where: { batchId: id } }), 10000);
      assert.equal(await prisma.importRow.count({ where: { batchId: id } }), 0);
      const elapsed = Date.now() - started; console.log(`确认一万行耗时 ${elapsed}ms`);
      assert.ok(elapsed < 30000);
    });
    await check('确认：到期清理保留成功证据且不重新入账', async () => {
      const id = (await upload(file([row(97)])).expect(201)).body.data.id, key = ledgerKey();
      await patch(id, 0, { version: 2, source: { sheet: '微信明细', row: 2 }, decision: 'include' }).expect(200);
      await confirm(id, 3, key).expect(201);
      const before = await counts();
      await prisma.importOperation.updateMany({ where: { batchId: id, operation: 'confirm' }, data: { receiptExpiresAt: new Date(Date.now() - 1000) } });
      await app.get(ImportCleanupService).run();
      await confirm(id, 3, key).expect(409).expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE'));
      assert.deepEqual(await counts(), before);
    });
    const { merchantAliasChecks } = await import('./import-merchant-alias.mjs');
    const { aliasKeyOf } = await code('imports/import-review.js');
    // The preceding revocation test intentionally leaves tokens[1] revoked. Use a fresh login without reviving it.
    await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${tokens[1]}`).expect(401);
    const aliasForeignToken = (await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
      .send({ account: users[1].account, password }).expect(200)).body.data.token;
    await merchantAliasChecks({ app, peer, prisma, instance, database, users, tokens: [tokens[0], aliasForeignToken], upload, read, patch, row, file, check,
      cleanup: app.get(ImportCleanupService), aliasKeyOf });
    const { aliasConfirmChecks } = await import('./import-alias-confirm.mjs');
    await aliasConfirmChecks({ app, peer, prisma, instance, database, users, tokens, upload, read, patch, row, file, check, confirm });
  } finally {
    await peer?.close(); await app?.close();
    delete process.env.IMPORT_CONFIRM_ENABLED;
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
