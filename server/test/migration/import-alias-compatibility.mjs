import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { startInstance } from '../../scripts/db/instance.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';
import { ROW, workbook, zip } from '../imports/xlsx-fixture.ts';

// Separate required check against an actual independently built main, following the other compatibility runners.
const root = fileURLToPath(new URL('../../', import.meta.url));
const envBefore = new Map(Object.entries(process.env));
let instance, oldApp, newApp;
try {
  assert.ok(process.argv[2], '须提供独立构建的 main server 目录');
  const baseline = resolve(process.argv[2]);
  const revision = (cwd, ref) => execFileSync('git', ['rev-parse', '--verify', ref], { cwd, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(revision(baseline, 'HEAD'), revision(root, process.argv[3] ?? 'origin/main'));
  assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: baseline, encoding: 'utf8', windowsHide: true }).trim(), '');
  instance = await startInstance();
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  process.env.NODE_ENV = 'test'; process.env.PORT = '3003'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.IMPORT_CONFIRM_ENABLED = 'true';
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const oldRequire = createRequire(resolve(baseline, 'package.json'));
  const { Test: OldTest } = await import(pathToFileURL(oldRequire.resolve('@nestjs/testing')).href);
  const load = async (directory) => {
    const code = (name) => import(pathToFileURL(resolve(directory, 'dist', name)).href);
    return { ...await code('app.module.js'), ...await code('bootstrap.js'), ...await code('auth/auth-config.js'),
      ...await code('prisma/prisma.service.js'), ...await code('auth/password-hasher.js') };
  };
  const old = await load(baseline), next = await load(root);
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async (test, code) => {
    const module = await test.createTestingModule({ imports: [code.AppModule] }).overrideProvider(code.AUTH_CONFIG).useValue(config).compile();
    const app = module.createNestApplication(); app.useLogger(false); code.configureApp(app); await app.init(); return app;
  };
  oldApp = await open(OldTest, old); newApp = await open(Test, next);
  const oldPrisma = oldApp.get(old.PrismaService), prisma = newApp.get(next.PrismaService);
  const password = 'alias compatibility fixture password', account = 'alias_compat_fixture';
  await oldPrisma.user.create({ data: { id: ledgerId(), account, passwordHash: await oldApp.get(old.PasswordHasher).hash(password) } });
  const token = (await request(oldApp.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey()).send({ account, password }).expect(200)).body.data.token;
  const file = zip(workbook({ rows: [ROW.map((value, i) => i === 2 ? '兼容商户' : value)] }));
  const upload = async (app) => (await request(app.getHttpServer()).post('/imports').set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', ledgerKey()).set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(file).expect(201)).body.data.id;
  const read = async (app, id, version) => (await request(app.getHttpServer()).get(`/imports/${id}?version=${version}`)
    .set('Authorization', `Bearer ${token}`).expect(200)).body.data;
  const patch = (app, id, key, body) => request(app.getHttpServer()).patch(`/imports/${id}/rows/0`)
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);
  const source = { sheet: '微信明细', row: 2 };
  const oldBatch = await upload(oldApp);
  assert.equal((await read(oldApp, oldBatch, 1)).summary.stagingVersion, 2);
  const beforeSave = await read(oldApp, oldBatch, 1);
  await patch(oldApp, oldBatch, ledgerKey(), { version: 1, source, corrections: { merchant: '学校食堂' }, saveMerchantAlias: true }).expect(400);
  assert.deepEqual(await read(oldApp, oldBatch, 1), beforeSave);
  assert.equal(await prisma.importMerchantAlias.count(), 0);
  console.log('EFFECT ' + JSON.stringify({ step: 'latest-main-before', saveAliasAccepted: false, merchant: beforeSave.rows[0].review.effective.merchant }));
  const key = ledgerKey(), body = { version: 1, source, corrections: { merchant: '旧服务修正' } };
  const oldResult = (await patch(oldApp, oldBatch, key, body).expect(200)).body.data;
  assert.deepEqual((await patch(newApp, oldBatch, key, body).expect(200)).body.data, oldResult);
  assert.equal((await read(newApp, oldBatch, 2)).rows[0].review.effective.merchant, '旧服务修正');
  await patch(newApp, oldBatch, ledgerKey(), { version: 2, source, corrections: { merchant: '旧批次继续修正' } }).expect(200);
  assert.equal((await read(oldApp, oldBatch, 3)).rows[0].review.effective.merchant, '旧批次继续修正');
  console.log('PASS 真实旧服务在新增结构上上传、审阅、修正可用；新服务兼容旧批次与旧幂等结果');

  const first = await upload(newApp);
  await patch(newApp, first, ledgerKey(), { version: 1, source, corrections: { merchant: '兼容别名' }, saveMerchantAlias: true })
    .expect((res) => assert.equal(res.status, 200, JSON.stringify(res.body.error)));
  const matched = await upload(newApp), view = await read(newApp, matched, 1);
  assert.deepEqual(view.rows[0].review.merchantAlias, { merchant: '兼容别名', version: 1 });
  const downgraded = await read(oldApp, matched, 1);
  assert.equal(downgraded.duplicateDetection, 'unavailable'); assert.equal(downgraded.rows[0].review, undefined);
  await patch(oldApp, matched, ledgerKey(), { version: 1, source, decision: 'skip' }).expect(409)
    .expect((res) => assert.equal(res.body.error.code, 'IMPORT_REVIEW_UNAVAILABLE'));
  await request(oldApp.getHttpServer()).post(`/imports/${matched}/confirm`).set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', ledgerKey()).send({ version: 1 }).expect(409)
    .expect((res) => assert.equal(res.body.error.code, 'IMPORT_REVIEW_UNAVAILABLE'));
  assert.deepEqual(await read(newApp, matched, 1), view);
  console.log('PASS 真实旧服务拒绝审阅新暂存版本；恢复新服务后原预览与别名版本快照不变');

  await request(oldApp.getHttpServer()).post(`/imports/${matched}/cancel`).set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', ledgerKey()).send({ version: 1 }).expect(201);
  assert.equal(await prisma.importMerchantAlias.count(), 1);
  const afterCancel = await upload(newApp);
  assert.equal((await read(newApp, afterCancel, 1)).rows[0].review.effective.merchant, '兼容别名');
  assert.equal(await prisma.ledgerEntry.count(), 0); assert.equal(await prisma.importSourceEvidence.count(), 0);
  console.log('PASS 旧服务可取消新批次，别名保留并用于后续上传；全程无账目或来源证据写入');
  await patch(newApp, oldBatch, ledgerKey(), { version: 3, source, decision: 'include' }).expect(200);
  const receipt = (await request(newApp.getHttpServer()).post(`/imports/${oldBatch}/confirm`)
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', ledgerKey()).send({ version: 4 }).expect(201)).body.data;
  const stored = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: receipt.entries[0].entryId } });
  assert.equal(stored.merchant, '旧批次继续修正'); assert.equal(stored.source, 'wechat');
  assert.equal(await prisma.importSourceEvidence.count(), 1);
  console.log('PASS 新服务可实际确认旧版本 2 批次，商户修正和来源证据正确');
} catch (error) {
  // Assertions use synthetic fixtures; driver/command errors must not print connection strings or parameters.
  const reason = error instanceof assert.AssertionError || /^expected [0-9]{3} /.test(error.message) ? error.message : error.name;
  console.error(`FAIL 别名旧服务兼容检查 ${reason}`);
  const frame = error.stack?.split('\n').find((line) => /import-alias-compatibility\.mjs:[0-9]+/.test(line));
  if (frame) console.error(frame.trim());
  process.exitCode = 1;
} finally {
  await newApp?.close(); await oldApp?.close(); await instance?.dispose();
  for (const name of Object.keys(process.env)) if (!envBefore.has(name)) delete process.env[name];
  for (const [name, value] of envBefore) process.env[name] = value;
}
