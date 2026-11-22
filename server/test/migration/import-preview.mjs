import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';

export async function importPreviewChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { ImportCleanupService } = await code('imports/import-cleanup.service.js');
  const { ImportPreviewService } = await code('imports/import-preview.service.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
    const app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init(); return app;
  };
  let app, peer;
  try {
    app = await open(); peer = await open();
    const prisma = app.get(PrismaService), password = 'import fixture password';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['a', 'b'].map((name) => ({ id: ledgerId(), account: `import_fixture_${name}`, passwordHash }));
    await prisma.user.createMany({ data: users });
    const tokens = [];
    for (const user of users) tokens.push((await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
      .send({ account: user.account, password }).expect(200)).body.data.token);
    const bytes = await readFile(resolve(root, 'test/imports/fixtures/wechat-sanitized.xlsx'));
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const upload = (key, token = tokens[0], target = app, file = bytes) => request(target.getHttpServer()).post('/imports')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).set('Content-Type', mime).send(file);
    const get = ({ id, version }, token = tokens[0], extra = '') => request(app.getHttpServer())
      .get(`/imports/${id}?version=${version}&limit=100${extra}`).set('Authorization', `Bearer ${token}`);
    const cancel = ({ id, version }, key, token = tokens[0], target = app) => request(target.getHttpServer()).post(`/imports/${id}/cancel`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ version });
    let batch; const uploadKey = ledgerKey();
    await check('导入真实 HTTP/MySQL：上传、本人预览、归属和不写账', async () => {
      batch = (await upload(uploadKey).expect(201)).body.data;
      assert.equal(batch.confirmationAvailable, false); assert.equal(batch.duplicateDetection, 'complete');
      assert.equal(batch.version, 2);
      await get({ ...batch, version: 1 }).expect(409).expect((res) => {
        assert.equal(res.body.error.code, 'IMPORT_VERSION_CONFLICT');
        assert.equal(res.body.error.details.currentVersion, batch.version);
      });
      const preview = (await get(batch).expect(200)).body.data;
      assert.equal(preview.summary.total, 151); assert.equal(preview.rows.length, 100); assert.equal(preview.nextOffset, 100);
      assert.equal((await get(batch, tokens[0], '&offset=100').expect(200)).body.data.rows.length, 51);
      await get(batch, tokens[1]).expect(404);
      assert.equal(await prisma.ledgerEntry.count(), 0);
      const saved = await prisma.importRow.findMany({ where: { batchId: batch.id } });
      assert.equal(saved.length, 151); assert.ok(saved.every((row) => !('raw' in row.data)));
    });
    await check('导入幂等：跨实例重放、异文件冲突及用户隔离', async () => {
      const replay = (await upload(uploadKey, tokens[0], peer).expect(201)).body.data;
      assert.equal(replay.id, batch.id); assert.equal(replay.version, batch.version);
      await upload(uploadKey, tokens[0], app, Buffer.from('different file')).expect(409);
      const other = await upload(uploadKey, tokens[1]).expect(201); assert.notEqual(other.body.data.id, batch.id);
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('导入取消与清理：重放、越权、终态无预览及证据保留', async () => {
      const key = ledgerKey(); await cancel(batch, ledgerKey(), tokens[1]).expect(404);
      assert.equal((await cancel(batch, key).expect(201)).body.data.state, 'cancelled');
      assert.equal((await cancel(batch, key).expect(201)).body.data.state, 'cancelled');
      assert.equal((await get(batch).expect(200)).body.data.rows.length, 0);
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 0);
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch.id } })).summary, null);
      assert.equal((await upload(uploadKey).expect(201)).body.data.state, 'cancelled');
      assert.equal(await prisma.importOperation.count({ where: { batchId: batch.id } }), 2);
    });
    await check('导入到期读取与清理不恢复暂存', async () => {
      const key = ledgerKey(), batch = (await upload(key).expect(201)).body.data;
      await prisma.importBatch.update({ where: { id: batch.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      assert.equal((await get(batch).expect(200)).body.data.state, 'expired');
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 0);
      assert.equal((await upload(key).expect(201)).body.data.state, 'expired');
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('预览与到期清理并发保持同一批次状态和行快照', async () => {
      const batch = (await upload(ledgerKey()).expect(201)).body.data;
      await prisma.importBatch.update({ where: { id: batch.id }, data: { expiresAt: new Date(Date.now() + 3000) } });
      let release, reached;
      const held = new Promise((resolve) => { release = resolve; });
      const entered = new Promise((resolve) => { reached = resolve; });
      const original = prisma.$transaction.bind(prisma);
      prisma.$transaction = async (work, options) => original(async (tx) => {
        const find = tx.importRow.findMany.bind(tx.importRow);
        tx.importRow.findMany = async (...args) => { reached(); await held; return find(...args); };
        return work(tx);
      }, options);
      let reading;
      try {
        reading = get(batch).expect(200).then((response) => response);
        await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error('preview did not reach row query')), 10000))]);
        await new Promise((resolve) => setTimeout(resolve, 3200));
        const cleanup = peer.get(ImportCleanupService).run();
        const early = await Promise.race([cleanup.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 150))]);
        assert.equal(early, false, '清理应等待正在读取的批次锁');
        release();
        const response = await reading;
        assert.equal(response.body.data.state, 'preview_ready');
        assert.equal(response.body.data.rows.length, 100);
        await cleanup;
        assert.equal((await get(batch).expect(200)).body.data.state, 'expired');
        assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 0);
      } finally { release?.(); prisma.$transaction = original; }
    });
    await check('上传事务内故障整体回滚，原键可重新上传', async () => {
      const key = ledgerKey(), before = await prisma.importBatch.count();
      await instance.query(database, "CREATE TRIGGER import_upload_failure BEFORE INSERT ON import_operations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected upload failure'");
      try {
        await upload(key).expect(503);
        assert.equal(await prisma.importBatch.count(), before);
      } finally { await instance.query(database, 'DROP TRIGGER import_upload_failure'); }
      const created = await upload(key).expect(201);
      assert.equal(await prisma.importRow.count({ where: { batchId: created.body.data.id } }), 151);
    });
    await check('上传提交成功但确认丢失，原键重试不重复创建', async () => {
      const key = ledgerKey(), before = await prisma.importBatch.count();
      const original = prisma.$transaction.bind(prisma);
      prisma.$transaction = async (...args) => {
        const result = await original(...args);
        if (result?.state === 'preview_ready' && result?.duplicateDetection === 'complete') throw new Error('simulated lost commit acknowledgment');
        return result;
      };
      try { await upload(key).expect(503); } finally { prisma.$transaction = original; }
      assert.equal(await prisma.importBatch.count(), before + 1);
      const replay = await upload(key).expect(201);
      assert.equal(await prisma.importRow.count({ where: { batchId: replay.body.data.id } }), 151);
      assert.equal(await prisma.importBatch.count(), before + 1);
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('导入跨实例并发同键只创建一个批次', async () => {
      const key = ledgerKey();
      const [one, two] = await Promise.all([upload(key, tokens[0], app), upload(key, tokens[0], peer)]);
      assert.equal(one.status, 201); assert.equal(two.status, 201);
      assert.equal(one.body.data.id, two.body.data.id);
      assert.equal(await prisma.importOperation.count({ where: { userId: users[0].id, operation: 'upload', batchId: one.body.data.id } }), 1);
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('损坏与超限文件不产生成功批次', async () => {
      const before = await prisma.importBatch.count();
      await upload(ledgerKey(), tokens[0], app, Buffer.from('not an xlsx')).expect(400);
      await upload(ledgerKey(), tokens[0], app, Buffer.alloc(10 * 1024 * 1024 + 1)).expect(400);
      assert.equal(await prisma.importBatch.count(), before);
    });
    await check('跨实例同键取消只提交一次，异版本载荷冲突', async () => {
      const batch = (await upload(ledgerKey()).expect(201)).body.data, key = ledgerKey();
      const [first, second] = await Promise.all([cancel(batch, key), cancel(batch, key, tokens[0], peer)]);
      assert.equal(first.status, 201); assert.equal(second.status, 201);
      assert.deepEqual(first.body.data, second.body.data);
      assert.equal(await prisma.importOperation.count({ where: { batchId: batch.id, operation: 'cancel' } }), 1);
      const changed = await cancel({ ...batch, version: batch.version + 1 }, key).expect(409);
      assert.equal(changed.body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('取消事务中断时状态回滚，恢复后原键重试只取消一次', async () => {
      const batch = (await upload(ledgerKey()).expect(201)).body.data, key = ledgerKey();
      await instance.query(database, "CREATE TRIGGER import_cancel_failure BEFORE INSERT ON import_operations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected cancel failure'");
      try {
        await cancel(batch, key).expect(503);
        assert.equal((await prisma.importBatch.findUnique({ where: { id: batch.id } })).state, 'preview_ready');
        assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 151);
      } finally { await instance.query(database, 'DROP TRIGGER import_cancel_failure'); }
      assert.equal((await cancel(batch, key).expect(201)).body.data.version, batch.version + 1);
      assert.equal((await cancel(batch, key).expect(201)).body.data.version, batch.version + 1);
    });
    await check('清理失败事务回滚，解除故障后可重试并保留证据', async () => {
      const key = ledgerKey(), batch = (await upload(key).expect(201)).body.data;
      await cancel(batch, ledgerKey()).expect(201);
      await instance.query(database, "CREATE TRIGGER import_cleanup_failure BEFORE DELETE ON import_rows FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected cleanup failure'");
      try {
        await assert.rejects(app.get(ImportCleanupService).run());
        assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 151);
        assert.equal((await prisma.importBatch.findUnique({ where: { id: batch.id } })).cleanedAt, null);
      } finally { await instance.query(database, 'DROP TRIGGER import_cleanup_failure'); }
      await app.get(ImportCleanupService).run();
      assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 0);
      assert.equal((await upload(key).expect(201)).body.data.state, 'cancelled');
    });
    await check('独立清理入口可运行并清除已取消批次', async () => {
      const batch = (await upload(ledgerKey()).expect(201)).body.data;
      await cancel(batch, ledgerKey()).expect(201);
      const cli = await command(process.execPath, [resolve(root, 'scripts/db/import-cleanup.mjs')],
        { cwd: root, env: { ...process.env }, timeout: 30000, secrets: [process.env.DATABASE_URL] });
      assert.equal(cli.code, 0, cli.output);
      assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 0);
    });
    await check('服务重启后原键恢复同一批次和预览', async () => {
      const key = ledgerKey(), first = (await upload(key).expect(201)).body.data;
      await peer.close(); peer = await open();
      assert.deepEqual((await upload(key, tokens[0], peer).expect(201)).body.data, first);
      assert.equal((await get(first).expect(200)).body.data.summary.total, 151);
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('异常行保留后续修正的已识别字段，不保存额外列', async () => {
      const { zip, workbook, ROW, HEADERS } = await import('../imports/xlsx-fixture.ts');
      const row = ROW.map((value, i) => i === 5 ? { value: '0.001', type: 'n' } : value);
      const file = zip(workbook({ headers: [...HEADERS, '额外列'], rows: [[...row, 'do-not-save-extra']] }));
      const batch = (await upload(ledgerKey(), tokens[0], app, file).expect(201)).body.data;
      assert.equal(batch.version, 1);
      const result = (await get(batch).expect(200)).body.data;
      assert.equal(result.summary.invalid, 1); assert.equal(result.summary.sourceFormat, 'wechat-detail-v1');
      assert.equal(result.summary.stagingVersion, 3);
      assert.equal(result.rows[0].sourceFields.amount, '0.001');
      assert.equal(result.rows[0].sourceFields.merchant, '示例商户');
      assert.equal(result.rows[0].sourceTime, '2026-01-02T12:30:45+08:00');
      assert.equal(JSON.stringify(result).includes('do-not-save-extra'), false);
      assert.equal(JSON.stringify((await prisma.importRow.findFirst({ where: { batchId: batch.id } })).data).includes('do-not-save-extra'), false);
    });
    await check('一万行真实 HTTP 上传、持久化及末页预览完整', async () => {
      const { zip, workbook, ROW } = await import('../imports/xlsx-fixture.ts');
      const file = zip(workbook({ rows: Array(10000).fill(ROW) }));
      const batch = (await upload(ledgerKey(), tokens[0], app, file).expect(201)).body.data;
      assert.equal(await prisma.importRow.count({ where: { batchId: batch.id } }), 10000);
      const last = (await get(batch, tokens[0], '&offset=9900').expect(200)).body.data;
      assert.equal(last.summary.total, 10000); assert.equal(last.rows.length, 100); assert.equal(last.nextOffset, null);
      assert.equal(await prisma.ledgerEntry.count(), 0);
    });
    await check('解析期间撤销会话，事务复核拒绝提交且不保留批次', async () => {
      const service = app.get(ImportPreviewService), parser = service.parser;
      const original = parser.parse.bind(parser); let entered, release;
      const started = new Promise((resolve) => { entered = resolve; });
      const held = new Promise((resolve) => { release = resolve; });
      parser.parse = async (...args) => { entered(); await held; return original(...args); };
      const before = await prisma.importBatch.count();
      try {
        const pending = upload(ledgerKey(), tokens[1]).then((response) => response);
        await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('解析未开始')), 10000))]);
        await prisma.authSession.updateMany({ where: { userId: users[1].id }, data: { revokedAt: new Date() } });
        release();
        const response = await pending;
        assert.equal(response.status, 401);
        assert.equal(await prisma.importBatch.count(), before);
        assert.equal(await prisma.ledgerEntry.count(), 0);
      } finally { release?.(); parser.parse = original; }
    });
    await check('会话撤销后上传和预览均拒绝，既有批次不改变', async () => {
      const key = ledgerKey(), batch = (await upload(key).expect(201)).body.data;
      const before = await prisma.importBatch.count();
      await prisma.authSession.updateMany({ where: { userId: users[0].id }, data: { revokedAt: new Date() } });
      await upload(ledgerKey()).expect(401); await get(batch).expect(401);
      assert.equal(await prisma.importBatch.count(), before);
      assert.equal((await prisma.importBatch.findUnique({ where: { id: batch.id } })).state, 'preview_ready');
    });
  } finally {
    await peer?.close(); await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
