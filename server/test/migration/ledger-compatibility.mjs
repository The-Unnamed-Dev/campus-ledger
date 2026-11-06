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
  assert.ok(artifact.includes('LedgerModule'), 'target main must include manual ledger and query capabilities');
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
  assert.equal((await instance.query(database, "SHOW TABLES LIKE 'ledger_entries'")).length, 1);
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
  const current = { ...await code('app.module.js'), ...await code('bootstrap.js'),
    ...await code('auth/auth-config.js'), ...await code('prisma/prisma.service.js') };
  async function openNew() {
    process.env.DATABASE_URL = await instance.runtimeUrl(database);
    const module = await Test.createTestingModule({ imports: [current.AppModule] })
      .overrideProvider(current.AUTH_CONFIG).useValue(config).compile();
    newApp = module.createNestApplication(); newApp.useLogger(false); current.configureApp(newApp); await newApp.init();
  }
  await openNew();
  const key = ledgerKey(), body = { amount: '12.30', direction: 'expense', categoryId: fixture.categoryId, occurredOn: '2026-11-04' };
  const create = () => request(newApp.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);
  const first = await create(); assert.equal(first.status, 201); assert.deepEqual((await create()).body, first.body);
  assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n), 1);

  // Gate closed (schema-only mixed run): a quick request committed by the compatible service
  // before its response was lost is a quick v1 request, so the old main (quick v1 capable since
  // US-202) confirms it with the original identity, key and omitted-date payload. Adding the
  // date is still a different payload and conflicts. Quick v2 after the gate is enabled is
  // covered below and cannot be confirmed by the old version.
  const quickKey = ledgerKey(), quickBody = { amount: '7.77', direction: 'expense' };
  const currentPrisma = newApp.get(current.PrismaService);
  const transaction = currentPrisma.$transaction.bind(currentPrisma);
  let loseConfirmation = true;
  currentPrisma.$transaction = async (...args) => {
    const result = await transaction(...args);
    if (loseConfirmation && result?.amount === '7.77') {
      loseConfirmation = false;
      throw new Error('simulated response loss after quick commit');
    }
    return result;
  };
  let unknown;
  try {
    unknown = await request(newApp.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', quickKey).send(quickBody);
  } finally {
    currentPrisma.$transaction = transaction;
  }
  assert.equal(unknown.status, 503);
  assert.equal(unknown.body.error.code, 'LEDGER_RESULT_UNKNOWN');
  const committed = (await instance.query(database,
    'SELECT id,CAST(occurred_on AS CHAR) AS occurredOn FROM ledger_entries WHERE user_id=? AND amount_minor=777 ORDER BY created_at DESC LIMIT 1',
    [fixture.userId]))[0];
  assert.ok(committed?.id, 'the quick entry must commit before the response is lost');
  assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n), 2);

  await newApp.close(); newApp = undefined;
  await openOld();
  const oldQuick = await request(oldApp.getHttpServer()).post('/ledger/entries')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', quickKey).send(quickBody);
  assert.equal(oldQuick.status, 201, JSON.stringify(oldQuick.body));
  assert.equal(oldQuick.body.data.id, committed.id);
  assert.equal(oldQuick.body.data.occurredOn, committed.occurredOn);
  const oldManual = await request(oldApp.getHttpServer()).post('/ledger/entries')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', quickKey)
    .send({ ...quickBody, occurredOn: committed.occurredOn });
  assert.equal(oldManual.status, 409);
  assert.equal(oldManual.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const visibleDuringRollback = await request(oldApp.getHttpServer()).get(`/ledger/entries/${committed.id}`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(visibleDuringRollback.status, 200);
  assert.equal(visibleDuringRollback.body.data.id, committed.id);
  assert.equal(visibleDuringRollback.body.data.amount, '7.77');
  assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n), 2);

  await oldApp.close(); oldApp = undefined;
  await openNew();
  const confirmed = await request(newApp.getHttpServer()).post('/ledger/entries')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', quickKey).send(quickBody);
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.body.data.id, committed.id);
  assert.equal(confirmed.body.data.occurredOn, committed.occurredOn);
  assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n), 2);

  // ---- Spec 03 §7.4 / §13.5.12–15: #49 capability gate across real old and new versions ----
  const entryCount = async () => Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM ledger_entries'))[0].n);
  const on = (target) => ({
    post: (requestKey, payload) => request(target.getHttpServer()).post('/ledger/entries')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(payload),
    probe: () => request(target.getHttpServer()).patch(`/ledger/entries/${randomBytes(16).toString('hex')}`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', ledgerKey()).send({ version: 1, note: 'probe' }),
    detail: (id) => request(target.getHttpServer()).get(`/ledger/entries/${id}`).set('Authorization', `Bearer ${token}`),
  });
  // (a) Schema-only, gate closed: new capabilities are refused without occupying the key, and
  // the compatible service still writes v1 (proved below by the real old version replaying it).
  let api = on(newApp);
  const closedProbe = await api.probe();
  assert.equal(closedProbe.status, 503); assert.equal(closedProbe.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
  const closedDelete = await request(newApp.getHttpServer()).delete(`/ledger/entries/${committed.id}`)
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '1');
  assert.equal(closedDelete.status, 503); assert.equal(closedDelete.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
  const gatedKey = ledgerKey(), gatedBody = { amount: '21.00', direction: 'expense', occurredOn: '2026-11-04' };
  const refused = await api.post(gatedKey, { ...gatedBody, merchant: '门禁关闭' });
  assert.equal(refused.status, 503); assert.equal(refused.body.error.code, 'LEDGER_TEMPORARILY_UNAVAILABLE');
  assert.equal(await entryCount(), 2);
  const closedV1 = await api.post(gatedKey, gatedBody);
  assert.equal(closedV1.status, 201, 'the refused merchant request must not occupy its key');
  await newApp.close(); newApp = undefined;
  await openOld();
  api = on(oldApp);
  const oldProbe = await api.probe();
  assert.equal(oldProbe.status, 404, 'old main has no edit route; the rollout probe relies on this');
  assert.deepEqual((await api.post(gatedKey, gatedBody)).body, closedV1.body, 'gate-closed creates must stay v1');
  const oldKey = ledgerKey(), oldBody = { amount: '22.00', direction: 'income', occurredOn: '2026-11-04' };
  const oldCreated = await api.post(oldKey, oldBody); assert.equal(oldCreated.status, 201);
  await oldApp.close(); oldApp = undefined;

  // (b) Gate enabled on every compatible instance: v1 keys are still confirmed, new keys write v2.
  process.env.LEDGER_MUTATIONS_ENABLED = '1';
  await openNew();
  api = on(newApp);
  const openProbe = await api.probe();
  assert.equal(openProbe.status, 404); assert.equal(openProbe.body.error.code, 'NOT_FOUND');
  for (const [requestKey, payload, first] of [[oldKey, oldBody, oldCreated], [gatedKey, gatedBody, closedV1]]) {
    const replayed = await api.post(requestKey, payload);
    assert.equal(replayed.status, 201); assert.equal(replayed.body.data.id, first.body.data.id);
    assert.equal(replayed.body.data.merchant, null); assert.equal(replayed.body.data.version, 1);
    const withMerchant = await api.post(requestKey, { ...payload, merchant: '补商户' });
    assert.equal(withMerchant.status, 409); assert.equal(withMerchant.body.error.code, 'IDEMPOTENCY_CONFLICT');
  }
  // (c) Four v2 shapes commit, then lose their response.
  const v2 = [
    ['manual 省略 merchant', { amount: '31.01', direction: 'expense', occurredOn: '2026-11-04' }, 409, 'IDEMPOTENCY_CONFLICT'],
    ['manual 非空 merchant', { amount: '31.02', direction: 'expense', occurredOn: '2026-11-04', merchant: '食堂' }, 400, null],
    ['quick 省略 merchant', { amount: '31.03', direction: 'expense' }, 409, 'IDEMPOTENCY_CONFLICT'],
    ['quick 非空 merchant', { amount: '31.04', direction: 'expense', merchant: '超市' }, 400, null],
  ].map(([name, payload, oldStatus, oldCode]) => ({ name, payload, oldStatus, oldCode, key: ledgerKey() }));
  const v2Prisma = newApp.get(current.PrismaService);
  const v2Transaction = v2Prisma.$transaction.bind(v2Prisma);
  const lose = new Set(v2.map((c) => c.payload.amount));
  v2Prisma.$transaction = async (...args) => {
    const result = await v2Transaction(...args);
    if (lose.delete(result?.amount)) throw new Error('simulated response loss after v2 commit');
    return result;
  };
  try {
    for (const c of v2) {
      const lost = await api.post(c.key, c.payload);
      assert.equal(lost.status, 503, c.name); assert.equal(lost.body.error.code, 'LEDGER_RESULT_UNKNOWN', c.name);
    }
  } finally { v2Prisma.$transaction = v2Transaction; }
  const afterV2 = await entryCount();
  assert.equal(afterV2, 4 + v2.length);
  const merchantEntry = (await instance.query(database, 'SELECT id FROM ledger_entries WHERE amount_minor = 3102'))[0].id;
  await newApp.close(); newApp = undefined;

  // (d) A forbidden rollback: the old version cannot confirm any v2 request, and its read lacks
  // merchant/version, so neither its errors nor its reads prove anything about the original.
  await openOld();
  api = on(oldApp);
  for (const c of v2) {
    const response = await api.post(c.key, c.payload);
    assert.equal(response.status, c.oldStatus, `${c.name}: ${JSON.stringify(response.body)}`);
    if (c.oldCode) assert.equal(response.body.error.code, c.oldCode, c.name);
  }
  // §10.3.9 / §13.5.11: adding the server-chosen date to a quick v2 payload is a different
  // payload, so the old version cannot confirm it either way (no client-side "repair" path).
  for (const c of v2.filter((item) => item.payload.occurredOn === undefined)) {
    const minor = Math.round(Number(c.payload.amount) * 100);
    const { occurredOn } = (await instance.query(database,
      'SELECT CAST(occurred_on AS CHAR) AS occurredOn FROM ledger_entries WHERE amount_minor = ?', [minor]))[0];
    const dated = await api.post(c.key, { ...c.payload, occurredOn });
    assert.equal(dated.status, c.payload.merchant === undefined ? 409 : 400, `${c.name} 补日期: ${JSON.stringify(dated.body)}`);
    if (c.payload.merchant === undefined) assert.equal(dated.body.error.code, 'IDEMPOTENCY_CONFLICT');
  }
  const oldRead = await api.detail(merchantEntry);
  assert.equal(oldRead.status, 200);
  assert.equal(oldRead.body.data.merchant, undefined); assert.equal(oldRead.body.data.version, undefined);
  assert.equal(await entryCount(), afterV2, 'old-version responses must not create or remove entries');
  await oldApp.close(); oldApp = undefined;

  // (e) Recovery: restore the compatible version and confirm with identity, key and payload unchanged.
  await openNew();
  api = on(newApp);
  for (const c of v2) {
    const confirmedV2 = await api.post(c.key, c.payload);
    assert.equal(confirmedV2.status, 201, c.name);
    assert.equal(confirmedV2.body.data.amount, c.payload.amount);
    assert.equal(confirmedV2.body.data.merchant, c.payload.merchant ?? null);
    assert.deepEqual((await api.post(c.key, c.payload)).body, confirmedV2.body);
  }
  const newRead = await api.detail(merchantEntry);
  assert.equal(newRead.body.data.merchant, '食堂'); assert.equal(newRead.body.data.version, 1);
  assert.equal(await entryCount(), afterV2, 'confirmation must not create duplicate entries');
  assert.deepEqual(await instance.query(database, 'SELECT migration_name,checksum,finished_at FROM _prisma_migrations ORDER BY migration_name'), upgradedHistory);
  console.log(`PASS 实际旧 main ${expected}：带数据升级、旧会话、登录、重启，门禁关闭时快速 v1 未知结果由旧版与新版均可原键确认`);
  console.log('PASS #49 门禁：关闭时只产生 v1 且新能力 503 不占键；启用后 v1 原键确认、四类 v2 丢响应旧版 409/400 不能确认（quick 补日期载荷亦不能）、恢复兼容版原键确认且不重复入账');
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
