import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { publishBackupSet } from '../../../deploy/db-backup/backup-worker.mjs';
import { command, migrate } from '../../scripts/db/command.mjs';
import { changeBackupPermission } from '../../scripts/backup-permission.mjs';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261203140000_backup_export';
const id = () => randomBytes(16).toString('hex');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export async function backupMigrationChecks({ root, base, instance, check }) {
  await check('受控备份与导出迁移：逐 DDL 故障、向前恢复、重复迁移及旧账务兼容', async () => {
    const scratch = await mkdtemp(join(base, '.work-backup-'));
    try {
      const source = join(root, 'prisma/migrations');
      const target = join(scratch, 'migrations');
      await mkdir(target);
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      for (const name of await readdir(source)) {
        if (name === 'migration_lock.toml' || name < migration) {
          await cp(join(source, name), join(target, name), { recursive: true });
        }
      }
      const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
      const statements = sql
        .split(';')
        .map((value) => value.trim())
        .filter(Boolean);
      assert.equal(statements.length, 4);

      for (let stop = 1; stop <= statements.length; stop++) {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        const config = join(scratch, 'prisma.config.ts');
        const deploy = () => migrate({ root, config, env });
        await rm(join(target, migration), { recursive: true, force: true });
        const baseline = await deploy();
        assert.equal(baseline.code, 0, baseline.output);
        await seedLedgerHistory(instance, db);
        const before = await snapshotLedgerHistory(instance, db);

        await mkdir(join(target, migration));
        await writeFile(
          join(target, migration, 'migration.sql'),
          statements.slice(0, stop).join(';\n') + ';\nTHIS IS INVALID SQL;',
        );
        await waitForMigrationLocks(instance, db);
        assert.notEqual((await deploy()).code, 0);
        const tables = await instance.query(
          db,
          `SHOW TABLES WHERE Tables_in_${db} IN ('admin_backup_permissions', 'backup_jobs', 'account_export_jobs', 'backup_export_audits')`,
        );
        assert.equal(tables.length, stop);
        await assertFailedHistoryBlocksDeploy(instance, db, deploy);

        await writeFile(join(target, migration, 'migration.sql'), sql);
        const resolved = await command(
          process.execPath,
          [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'resolve', '--rolled-back', migration, '--config', config],
          { cwd: root, env, timeout: 60_000 },
        );
        assert.equal(resolved.code, 0, resolved.output);
        await waitForMigrationLocks(instance, db);
        assert.equal((await deploy()).code, 0);
        assert.equal(await snapshotLedgerHistory(instance, db), before);
        await waitForMigrationLocks(instance, db);
        assert.equal((await deploy()).code, 0);
        assert.equal(await snapshotLedgerHistory(instance, db), before);
      }
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base));
      assert.ok(basename(scratch).startsWith('.work-backup-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

export async function backupExportChecks({ root, base, instance, check }) {
  const load = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { AiClassificationWorker } = await load('ai/ai-classification.worker.js');
  const { EngagementWorker } = await load('engagement/engagement.module.js');
  const { BackupExportService } = await load('backup-export/backup-export.service.js');
  const { BACKUP_EXPORT_CLOCK } = await load('backup-export/backup-export.types.js');
  const { decodeMasterKey, openAccountExport } = await load('backup-export/backup-export-crypto.js');
  const { parseUstarArchive } = await load('backup-export/backup-export-storage.js');

  const db = await instance.createDatabase();
  const recoveryDb = await instance.createDatabase();
  const applied = await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) } });
  assert.equal(applied.code, 0, applied.output);

  const scratch = await mkdtemp(join(base, '.work-backup-http-'));
  const publishDir = join(scratch, 'published');
  const exportDir = join(scratch, 'exports');
  const backupSourceRoot = join(scratch, 'sources');
  await mkdir(publishDir, { recursive: true });
  await mkdir(exportDir, { recursive: true });
  await mkdir(backupSourceRoot, { recursive: true });

  const workerToken = randomBytes(24).toString('base64url');
  const exportKey = randomBytes(32).toString('base64url');
  let workerMode = 'lock_busy';
  let workerHits = 0;

  // 启动真實本機回環受限 worker HTTP 端點，模擬維護鎖衝突與 #87 格式產物發佈。
  const workerServer = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/jobs') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${workerToken}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { jobId } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    workerHits++;
    if (workerMode === 'lock_busy') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'lock_busy' }));
      return;
    }
    const returnAccepted = workerMode === 'async';
    const disconnect = workerMode === 'async_disconnect';
    if (returnAccepted) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, accepted: true }));
    }
    // 構造可還原到隔離 MySQL 的最小真實 SQL 快照（含 _prisma_migrations 與業務表記錄）。
    const tablesSql = [];
    const migrationCreate = (await instance.query(db, 'SHOW CREATE TABLE `_prisma_migrations`'))[0]['Create Table'];
    const usersCreate = (await instance.query(db, 'SHOW CREATE TABLE `users`'))[0]['Create Table'];
    tablesSql.push(`${migrationCreate};`, `${usersCreate};`);
    const migRows = await instance.query(db, 'SELECT id, checksum, migration_name FROM `_prisma_migrations`');
    for (const m of migRows) {
      tablesSql.push(
        `INSERT INTO \`_prisma_migrations\` (\`id\`, \`checksum\`, \`finished_at\`, \`migration_name\`, \`started_at\`, \`applied_steps_count\`) VALUES ('${m.id}', '${m.checksum}', NOW(3), '${m.migration_name}', NOW(3), 1);`,
      );
    }
    const userRows = await instance.query(db, 'SELECT id, account, password_hash, role, enabled, security_version FROM `users`');
    for (const u of userRows) {
      tablesSql.push(
        `INSERT INTO \`users\` (\`id\`, \`account\`, \`password_hash\`, \`role\`, \`enabled\`, \`security_version\`) VALUES ('${u.id}', '${u.account}', '${u.password_hash}', '${u.role}', ${Number(u.enabled)}, ${u.security_version});`,
      );
    }

    const setDir = join(backupSourceRoot, jobId);
    await mkdir(setDir, { recursive: true });
    const manifestBuf = Buffer.from(
      `format=1\nenvironment=test\nsource_uuid=11111111-1111-1111-1111-111111111111\nschema=${db}\nrevision=${'7'.repeat(40)}\nauth_keyring_ref=v1\nrecovery_point_utc=20261201T120000Z\n`,
    );
    const dbBuf = Buffer.from(tablesSql.join('\n'), 'utf8');
    const avBuf = Buffer.from('avatar-archive-fixture', 'utf8');
    const sumsBuf = Buffer.from(
      `${sha256(manifestBuf)}  manifest\n${sha256(dbBuf)}  database.sql.gpg\n${sha256(avBuf)}  avatars.tar.gpg\n`,
    );
    await writeFile(join(setDir, 'manifest'), manifestBuf);
    await writeFile(join(setDir, 'database.sql.gpg'), dbBuf);
    await writeFile(join(setDir, 'avatars.tar.gpg'), avBuf);
    await writeFile(join(setDir, 'SHA256SUMS'), sumsBuf);

    const published = await publishBackupSet({ jobId, sourceSetDir: setDir, publishDir });
    if (returnAccepted || disconnect) {
      await writeFile(join(publishDir, `job-${jobId}.result.json`), JSON.stringify({ jobId, ...published }), 'utf8');
      if (disconnect) res.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(published));
  });
  await new Promise((r) => workerServer.listen(0, '127.0.0.1', r));
  const workerPort = workerServer.address().port;

  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: await instance.runtimeUrl(db),
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
    BACKUP_PUBLISH_DIR: publishDir,
    BACKUP_WORKER_URL: `http://127.0.0.1:${workerPort}/jobs`,
    BACKUP_WORKER_TOKEN: workerToken,
    BACKUP_WORKER_TIMEOUT_MS: '10000',
    BACKUP_EXPORT_DIR: exportDir,
    BACKUP_EXPORT_ENCRYPTION_KEY: exportKey,
  };
  const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);

  const clock = { now: new Date('2026-12-01T12:00:00.000Z') };
  const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const apps = [];
  const open = async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(BACKUP_EXPORT_CLOCK)
      .useValue(() => clock.now)
      .overrideProvider(AiClassificationWorker)
      .useValue({})
      .overrideProvider(EngagementWorker)
      .useValue({})
      .overrideProvider(AUTH_CONFIG)
      .useValue(auth)
      .compile();
    const app = module.createNestApplication();
    apps.push(app);
    app.useLogger(false);
    configureApp(app);
    await app.init();
    return app;
  };

  try {
    const first = await open();
    const peer = await open();
    const prisma = first.get(PrismaService);
    const httpFirst = request(first.getHttpServer());
    const httpPeer = request(peer.getHttpServer());

    const createAccount = async (name, role = 'user') => {
      const userId = id();
      const token = randomBytes(32).toString('base64url');
      const now = new Date();
      await prisma.user.create({ data: { id: userId, account: name, passwordHash: 'scrypt$fixture_hash', role } });
      await prisma.authSession.create({
        data: {
          id: id(),
          userId,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          securityVersion: 0,
          lastUsedAt: now,
          expiresAt: new Date(now.getTime() + 86_400_000),
        },
      });
      return { userId, token };
    };

    const admin1 = await createAccount('backup_admin_1', 'admin');
    const admin2 = await createAccount('backup_admin_2', 'admin');
    const alice = await createAccount('backup_alice', 'user');

    await prisma.userContact.create({
      data: { id: id(), userId: alice.userId, type: 'phone', contact: '13900001111', verifiedAt: new Date() },
    });
    const foodCat = id();
    await prisma.category.create({
      data: { id: foodCat, userId: alice.userId, name: '校园餐饮', icon: 'food', direction: 'expense', isPreset: true },
    });
    await prisma.ledgerEntry.create({
      data: {
        id: id(),
        userId: alice.userId,
        amountMinor: 2580n,
        direction: 'expense',
        categoryId: foodCat,
        occurredOn: new Date('2026-11-20T00:00:00.000Z'),
        merchant: '绝密食堂窗口',
        note: '敏感手机13900001111',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    await check('真实 MySQL 权限门控、受控备份触发/锁冲突/下载与隔离恢复演练', async () => {
      await httpFirst.get('/admin/backup-export/capabilities').expect(401);
      await httpFirst.get('/admin/backups').set('Authorization', `Bearer ${alice.token}`).expect(403);
      // 初始未授细粒度权限，管理员访问返回 404
      await httpFirst.get('/admin/backups').set('Authorization', `Bearer ${admin1.token}`).expect(404);

      for (const perm of ['backup_read', 'backup_trigger', 'account_export']) {
        const res = await changeBackupPermission({
          prisma,
          operation: 'grant',
          account: 'backup_admin_1',
          permission: perm,
          operator: 'script:ci-verifier',
          reason: 'integration',
        });
        assert.equal(res.outcome, 'granted');
      }
      await changeBackupPermission({
        prisma,
        operation: 'grant',
        account: 'backup_admin_2',
        permission: 'account_export',
        operator: 'script:ci-verifier',
        reason: 'integration',
      });

      const lockKey = id();
      await httpFirst
        .post('/admin/backups')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', lockKey)
        .send({ purpose: '锁冲突探测' })
        .expect(503);

      // 同键同载荷重放返回已记录的 failed 快照，不再次触发 worker
      const hitsBeforeReplay = workerHits;
      const replayed = await httpPeer
        .post('/admin/backups')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', lockKey)
        .send({ purpose: '锁冲突探测' })
        .expect(200);
      assert.equal(replayed.body.data.state, 'failed');
      assert.equal(replayed.body.data.reason, 'lock_busy');
      assert.equal(workerHits, hitsBeforeReplay);

      workerMode = 'ok';
      const okRes = await httpFirst
        .post('/admin/backups')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', id())
        .send({ purpose: '隔离恢复验证备份' })
        .expect(201);
      const jobId = okRes.body.data.id;
      assert.equal(okRes.body.data.state, 'succeeded');

      const dl = await httpPeer
        .get(`/admin/backups/${jobId}/artifact`)
        .set('Authorization', `Bearer ${admin1.token}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      assert.equal(dl.headers['cache-control'], 'no-store');
      assert.equal(dl.headers['x-content-type-options'], 'nosniff');

      const archive = parseUstarArchive(dl.body);
      const restoredSql = archive.get('database.sql.gpg').toString('utf8');
      for (const stmt of restoredSql.split(';\n').map((s) => s.trim()).filter(Boolean)) {
        await instance.query(recoveryDb, stmt);
      }
      const srcCount = (await instance.query(db, 'SELECT COUNT(*) AS n FROM `_prisma_migrations`'))[0].n;
      const recCount = (await instance.query(recoveryDb, 'SELECT COUNT(*) AS n FROM `_prisma_migrations`'))[0].n;
      assert.equal(recCount, srcCount);
      const recAlice = await instance.query(recoveryDb, 'SELECT account, role FROM `users` WHERE id = ?', [alice.userId]);
      assert.equal(recAlice[0].account, 'backup_alice');

      // 单任务详情、异机异步 202 + job-<id>.result.json 核对与游标分页
      const single = await httpPeer.get(`/admin/backups/${jobId}`).set('Authorization', `Bearer ${admin1.token}`).expect(200);
      assert.equal(single.body.data.id, jobId);

      workerMode = 'async';
      const asyncRes = await httpFirst
        .post('/admin/backups')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', id())
        .send({ purpose: '异步停写备份验证' })
        .expect(202);
      const asyncJobId = asyncRes.body.data.id;
      assert.equal(asyncRes.body.data.state, 'running');
      let reconciled = null;
      for (let i = 0; i < 40; i++) {
        const res = await httpPeer.get(`/admin/backups/${asyncJobId}`).set('Authorization', `Bearer ${admin1.token}`).expect(200);
        if (res.body.data.state === 'succeeded') {
          reconciled = res.body.data;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(reconciled?.state, 'succeeded');

      workerMode = 'async_disconnect';
      const lostKey = id();
      const lostPayload = { purpose: '回执中断后核对原任务' };
      const sendLostRequest = () => httpFirst.post('/admin/backups')
        .set('Authorization', `Bearer ${admin1.token}`).set('Idempotency-Key', lostKey).send(lostPayload);
      const callsBefore = workerHits;
      await sendLostRequest().expect(503);
      const recoveredJob = await sendLostRequest().expect(200);
      assert.equal(recoveredJob.body.data.state, 'succeeded');
      assert.equal(workerHits, callsBefore + 1);

      const page1 = await httpFirst.get('/admin/backups').set('Authorization', `Bearer ${admin1.token}`).expect(200);
      assert.ok(page1.body.data.items.length >= 2);
      const beforePage = await httpFirst
        .get(`/admin/backups?before=${page1.body.data.items[0].id}`)
        .set('Authorization', `Bearer ${admin1.token}`)
        .expect(200);
      assert.ok(beforePage.body.data.items.every((row) => row.id !== page1.body.data.items[0].id));
    });

    await check('真实 MySQL 单账户导出、零 PII、撤销权限拒绝与 24 小时过期清理', async () => {
      const expKey = id();
      const expRes = await httpFirst
        .post('/admin/account-exports')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', expKey)
        .send({ targetUserId: alice.userId, purpose: '真实库核对', startOn: '2026-11-01', endOn: '2026-11-30' })
        .expect(201);
      const expId = expRes.body.data.id;
      assert.equal(expRes.body.data.recordCount, 1);

      const replayedExp = await httpPeer
        .post('/admin/account-exports')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', expKey)
        .send({ targetUserId: alice.userId, purpose: '真实库核对', startOn: '2026-11-01', endOn: '2026-11-30' })
        .expect(200);
      assert.equal(replayedExp.body.data.id, expId);

      await httpFirst
        .post('/admin/account-exports')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', expKey)
        .send({ targetUserId: alice.userId, purpose: '修改用途冲突', startOn: '2026-11-01', endOn: '2026-11-30' })
        .expect(409);

      // 并发 running 任务在真实 MySQL 事务中触发 REQUEST_IN_PROGRESS (409)
      const activeExportId = id();
      await prisma.accountExportJob.create({
        data: {
          id: activeExportId,
          actorId: admin1.userId,
          targetUserId: alice.userId,
          keyHash: createHash('sha256').update(id()).digest('hex'),
          requestDigest: '0'.repeat(64),
          purpose: '并发占用中',
          startOn: new Date('2026-11-01T00:00:00Z'),
          endOn: new Date('2026-11-02T00:00:00Z'),
          state: 'running',
          createdAt: new Date(clock.now.getTime() - 1000),
        },
      });
      await httpFirst
        .post('/admin/account-exports')
        .set('Authorization', `Bearer ${admin1.token}`)
        .set('Idempotency-Key', id())
        .send({ targetUserId: alice.userId, purpose: '被并发拦截', startOn: '2026-11-01', endOn: '2026-11-30' })
        .expect(409);
      await prisma.accountExportJob.update({
        where: { id: activeExportId },
        data: { state: 'failed', reason: 'test_done', finishedAt: clock.now },
      });

      const expList = await httpFirst.get('/admin/account-exports').set('Authorization', `Bearer ${admin1.token}`).expect(200);
      await httpFirst
        .get(`/admin/account-exports?before=${expList.body.data.items[0].id}`)
        .set('Authorization', `Bearer ${admin1.token}`)
        .expect(200);
      const auditList = await httpFirst.get('/admin/backup-export/audit').set('Authorization', `Bearer ${admin1.token}`).expect(200);
      await httpFirst
        .get(`/admin/backup-export/audit?before=${auditList.body.data.items[0].id}`)
        .set('Authorization', `Bearer ${admin1.token}`)
        .expect(200);

      const numbered = async (path, actor) => (await httpFirst.get('/admin/' + path + '?page=1')
        .set('Authorization', 'Bearer ' + actor.token).expect(200)).body.data;
      assert.equal((await numbered('backups', admin1)).total, await prisma.backupJob.count());
      assert.equal((await numbered('account-exports', admin1)).total, expList.body.data.items.length);
      assert.deepEqual(await numbered('account-exports', admin2), { page: 1, total: 0, items: [] });
      const limitedAudit = await numbered('backup-export/audit', admin2);
      assert.equal(limitedAudit.total, 1);
      assert.equal(limitedAudit.items[0].scope, 'permission');
      await httpFirst.get('/admin/backups?page=1').set('Authorization', 'Bearer ' + admin2.token).expect(404);

      // 不同管理员不能查看或下载他人发起的导出
      await httpPeer.get(`/admin/account-exports/${expId}`).set('Authorization', `Bearer ${admin2.token}`).expect(404);
      await httpPeer.get(`/admin/account-exports/${expId}/download`).set('Authorization', `Bearer ${admin2.token}`).expect(404);

      const dl = await httpPeer
        .get(`/admin/account-exports/${expId}/download`)
        .set('Authorization', `Bearer ${admin1.token}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const plain = openAccountExport(
        dl.body,
        decodeMasterKey(exportKey),
        `campus-ledger:account-export:v1:${expId}:${admin1.userId}:${alice.userId}`,
      ).toString('utf8');
      assert.ok(plain.includes('"amount":"25.80"'));
      assert.ok(plain.includes('"categoryName":"校园餐饮"'));
      assert.ok(!plain.includes('13900001111'));
      assert.ok(!plain.includes('绝密食堂窗口'));
      assert.ok(!plain.includes('scrypt$'));

      // 撤销权限后拒绝查询与下载
      await changeBackupPermission({
        prisma,
        operation: 'revoke',
        account: 'backup_admin_1',
        permission: 'account_export',
        operator: 'script:ci-verifier',
        reason: 'revoke check',
      });
      await httpFirst.get(`/admin/account-exports/${expId}`).set('Authorization', `Bearer ${admin1.token}`).expect(401);
      await httpFirst.get(`/admin/account-exports/${expId}/download`).set('Authorization', `Bearer ${admin1.token}`).expect(401);
      const newToken = randomBytes(32).toString('base64url');
      await prisma.authSession.create({ data: {
        id: id(), userId: admin1.userId, tokenHash: sha256(newToken), securityVersion: 1,
        lastUsedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
      } });
      admin1.token = newToken;
      await httpFirst.get(`/admin/account-exports/${expId}`).set('Authorization', `Bearer ${admin1.token}`).expect(404);

      // 恢复权限后推进 24 小时，验证过期清理
      await changeBackupPermission({
        prisma,
        operation: 'grant',
        account: 'backup_admin_1',
        permission: 'account_export',
        operator: 'script:ci-verifier',
        reason: 're-grant',
      });
      clock.now = new Date('2026-12-02T12:00:01.000Z');
      await httpFirst.get(`/admin/account-exports/${expId}/download`).set('Authorization', `Bearer ${admin1.token}`).expect(404);
      assert.equal(existsSync(join(exportDir, `${expId}.enc`)), false);
      const service = first.get(BackupExportService);
      assert.equal(await service.cleanupExpiredExports(), 1);
      const earlierFailure = await prisma.accountExportJob.findUniqueOrThrow({ where: { id: activeExportId } });
      assert.ok(earlierFailure.cleanedAt);
      const abandoned = await prisma.accountExportJob.create({ data: {
        id: id(), actorId: admin1.userId, targetUserId: alice.userId, keyHash: sha256(id()),
        requestDigest: sha256('abandoned'), purpose: '中断清理', startOn: new Date('2026-11-01T00:00:00Z'),
        endOn: new Date('2026-11-02T00:00:00Z'), state: 'running',
        createdAt: new Date(clock.now.getTime() - 86_400_000),
      } });
      const orphan = join(exportDir, `${abandoned.id}.enc`);
      const orphanManifest = join(exportDir, `${abandoned.id}.manifest.json`);
      await writeFile(orphan, 'synthetic encrypted orphan');
      await writeFile(orphanManifest, '{}');
      assert.equal(await service.cleanupExpiredExports(), 1);
      assert.equal(existsSync(orphan), false);
      assert.equal(existsSync(orphanManifest), false);
      const collected = await prisma.accountExportJob.findUniqueOrThrow({ where: { id: abandoned.id } });
      assert.equal(collected.state, 'failed');
      assert.ok(collected.cleanedAt);
      const audit = await prisma.backupExportAudit.findFirstOrThrow({ where: { jobId: expId } });
      await assert.rejects(prisma.backupExportAudit.update({ where: { id: audit.id }, data: { outcome: 'forbidden' } }), /denied/i);
      await assert.rejects(prisma.backupExportAudit.delete({ where: { id: audit.id } }), /denied/i);
      assert.equal((await prisma.backupExportAudit.findUniqueOrThrow({ where: { id: audit.id } })).outcome, audit.outcome);

      // 会话中账号被降权（role='user'）或停用（enabled=false）后立即拒绝现有会话访问
      await prisma.user.update({ where: { id: admin2.userId }, data: { role: 'user' } });
      await httpFirst.get('/admin/account-exports').set('Authorization', `Bearer ${admin2.token}`).expect(403);
      await prisma.user.update({ where: { id: admin2.userId }, data: { role: 'admin', enabled: false } });
      await httpFirst.get('/admin/account-exports').set('Authorization', `Bearer ${admin2.token}`).expect(401);
    });
  } finally {
    await Promise.all(apps.map((app) => app.close().catch(() => undefined)));
    await new Promise((r) => workerServer.close(() => r()));
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(scratch, { recursive: true, force: true });
  }
}
