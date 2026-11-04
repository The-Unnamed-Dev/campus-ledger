import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import request from 'supertest';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerKey, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

// Separate required compatibility check: use the actual, independently built target main.
const root = fileURLToPath(new URL('../../', import.meta.url));
const previous = new Map(Object.entries(process.env));
let instance, oldApp, newApp;
try {
  assert.ok(process.argv[2], '须提供独立构建的最新 main server 目录');
  const baseline = resolve(process.argv[2]);
  const revision = (cwd, ref) => execFileSync('git', ['rev-parse', '--verify', ref], { cwd, encoding: 'utf8', windowsHide: true }).trim();
  const expected = revision(root, process.argv[3] ?? 'origin/main');
  assert.equal(revision(baseline, 'HEAD'), expected, '旧服务须由当前目标 main 构建');
  assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: baseline, encoding: 'utf8', windowsHide: true }).trim(), '');
  const artifact = await readFile(resolve(baseline, 'dist/app.module.js'));
  assert.ok(artifact.includes('AuthModule') && artifact.includes('CategoriesModule') && artifact.includes('UsersModule'));
  assert.ok(!artifact.includes('LedgerModule'));
  const oldRequire = createRequire(resolve(baseline, 'package.json'));
  const { Test: OldTest } = await import(pathToFileURL(oldRequire.resolve('@nestjs/testing')).href);
  const oldCode = (file) => import(pathToFileURL(resolve(baseline, 'dist', file)).href);
  const old = { ...await oldCode('app.module.js'), ...await oldCode('bootstrap.js'),
    ...await oldCode('auth/auth-config.js'), ...await oldCode('prisma/prisma.service.js'), ...await oldCode('auth/password-hasher.js') };
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  instance = await startInstance();
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  assert.equal((await migrate({ root: baseline, env })).code, 0);
  assert.equal((await instance.query(database, "SHOW TABLES LIKE 'ledger_entries'")).length, 0);
  const fixture = await seedLedgerHistory(instance, database);
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001';
  const oldUrl = await instance.runtimeUrl(database);
  process.env.DATABASE_URL = oldUrl;
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  async function openOld() {
    process.env.DATABASE_URL = oldUrl;
    const module = await OldTest.createTestingModule({ imports: [old.AppModule] }).overrideProvider(old.AUTH_CONFIG).useValue(config).compile();
    oldApp = module.createNestApplication(); oldApp.useLogger(false); old.configureApp(oldApp); await oldApp.init();
  }
  await openOld();
  const oldPrisma = oldApp.get(old.PrismaService);
  await oldPrisma.user.update({ where: { id: fixture.userId }, data: { passwordHash: await oldApp.get(old.PasswordHasher).hash('ledger compatibility password') } });
  const login = async () => {
    const response = await request(oldApp.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
      .send({ account: 'ledger_upgrade_fixture', password: 'ledger compatibility password' });
    assert.equal(response.status, 200); return response.body.data.token;
  };
  const token = await login();
  const before = await snapshotLedgerHistory(instance, database);
  assert.equal((await migrate({ root, env })).code, 0);
  assert.equal(await snapshotLedgerHistory(instance, database), before, '升级不得改变既有数据');
  const upgradedHistory = await instance.query(database, 'SELECT migration_name,checksum,finished_at FROM _prisma_migrations ORDER BY migration_name');
  for (let restart = 0; restart < 2; restart++) {
    for (const route of ['/healthz', '/readyz', '/auth/me', '/users/me', '/categories']) {
      const response = await request(oldApp.getHttpServer()).get(route).set('Authorization', `Bearer ${token}`);
      assert.equal(response.status, 200, `旧服务 ${route} 不兼容`);
      if (route === '/users/me') assert.equal(response.body.data.school, '人工学校');
    }
    const categoryKey = ledgerKey(), categoryBody = { name: `升级后旧分类${restart}`, icon: 'food', direction: 'expense' };
    const create = () => request(oldApp.getHttpServer()).post('/categories').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', categoryKey).send(categoryBody);
    const first = await create(); assert.equal(first.status, 201); assert.deepEqual((await create()).body, first.body);
    await login();
    await oldApp.close(); oldApp = undefined;
    if (restart === 0) await openOld();
  }
  // Current service on the same upgraded DB accepts a genuine old session and category.
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  const { Test } = await import('@nestjs/testing');
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js'), { configureApp } = await code('bootstrap.js'), { AUTH_CONFIG } = await code('auth/auth-config.js');
  const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
  newApp = module.createNestApplication(); newApp.useLogger(false); configureApp(newApp); await newApp.init();
  const key = ledgerKey(), body = { amount: '12.30', direction: 'expense', categoryId: fixture.categoryId, occurredOn: '2026-11-04' };
  const create = () => request(newApp.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);
  const first = await create(); assert.equal(first.status, 201); assert.deepEqual((await create()).body, first.body);
  assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n), 1);
  assert.deepEqual(await instance.query(database, 'SELECT migration_name,checksum,finished_at FROM _prisma_migrations ORDER BY migration_name'), upgradedHistory);
  console.log(`PASS 实际旧 main ${expected}：带数据升级、旧会话、分类写入与重放、资料、健康、登录、重启及新记账兼容`);
  console.log(`BASELINE 原始 app.module.js SHA256=${createHash('sha256').update(artifact).digest('hex')}`);
} catch (error) {
  console.error('FAIL 记账真实旧 main 兼容检查（不输出原始错误或凭据）');
  const frame = error.stack?.split('\n').find((line) => line.includes('ledger-compatibility.mjs:'));
  if (frame) console.error(frame.trim());
  process.exitCode = 1;
} finally {
  await newApp?.close(); await oldApp?.close(); await instance?.dispose();
  for (const name of Object.keys(process.env)) if (!previous.has(name)) delete process.env[name];
  for (const [name, value] of previous) process.env[name] = value;
}
