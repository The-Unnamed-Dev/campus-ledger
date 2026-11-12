import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import request from 'supertest';
import { lockKey, migrate } from '../../scripts/db/command.mjs';
import { startInstance } from '../../scripts/db/instance.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const migrationName = '20261112120000_profile_nickname';
const key = () => randomBytes(24).toString('base64url');

async function open(server, config) {
  const require = createRequire(resolve(server, 'package.json'));
  const { Test } = await import(pathToFileURL(require.resolve('@nestjs/testing')).href);
  const code = (file) => import(pathToFileURL(resolve(server, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
  const app = module.createNestApplication();
  app.useLogger(false);
  configureApp(app);
  try {
    await app.init();
    return { app, prisma: app.get(PrismaService), hasher: app.get(PasswordHasher) };
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function verify(instance, baseline) {
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const history = () => instance.query(database,
    'SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name');
  assert.equal((await migrate({ root: baseline, env })).code, 0, '旧版迁移失败');
  const beforeHistory = await history();
  assert.ok(!beforeHistory.some((row) => row.migration_name === migrationName), '基线必须早于昵称迁移');
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let legacy = await open(baseline, config);
  let current;
  try {
    const userId = randomBytes(16).toString('hex'), account = 'profile_nickname_fixture', password = 'profile nickname fixture password';
    await legacy.prisma.user.create({ data: { id: userId, account, passwordHash: await legacy.hasher.hash(password) } });
    const login = await request(legacy.app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key())
      .send({ account, password }).expect(200);
    const token = login.body.data.token;
    const get = (runtime) => request(runtime.app.getHttpServer()).get('/users/me').set('Authorization', `Bearer ${token}`);
    const patch = (runtime, operation, body) => request(runtime.app.getHttpServer()).patch('/users/me')
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', operation).send(body);
    const profile = () => instance.query(database, 'SELECT user_id, school, grade, version, avatar_id FROM user_profiles WHERE user_id=?', [userId]);
    const originalKey = key(), originalBody = { version: 0, school: '同济大学', grade: '一年级' };
    const original = (await patch(legacy, originalKey, originalBody).expect(200)).body;
    const beforeProfile = await profile();
    const lock = lockKey(new URL(env.DATABASE_URL));
    assert.equal(Number((await instance.query(database, 'SELECT GET_LOCK(?, 0) AS acquired', [lock]))[0].acquired), 1);
    try {
      assert.notEqual((await migrate({ root, env })).code, 0, '迁移锁竞争时不得继续');
      assert.deepEqual(await history(), beforeHistory);
      assert.deepEqual(await profile(), beforeProfile);
    } finally {
      assert.equal(Number((await instance.query(database, 'SELECT RELEASE_LOCK(?) AS released', [lock]))[0].released), 1);
    }

    assert.equal((await migrate({ root, env })).code, 0, '带数据升级失败');
    assert.deepEqual(await profile(), beforeProfile);
    const expandedHistory = await history();
    assert.deepEqual(expandedHistory.filter((row) => row.migration_name !== migrationName), beforeHistory);
    assert.ok(expandedHistory.some((row) => row.migration_name === migrationName && row.finished_at && !row.rolled_back_at));
    assert.equal(Object.hasOwn((await get(legacy).expect(200)).body.data, 'nickname'), false);
    current = await open(root, config);
    assert.equal((await get(current).expect(200)).body.data.nickname, null);
    assert.deepEqual((await patch(current, originalKey, originalBody).expect(200)).body, original);
    assert.equal((await patch(current, originalKey, { ...originalBody, nickname: '别名' }).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');

    const nicknameKey = key(), nicknameBody = { version: 1, nickname: '😀'.repeat(20) };
    const saved = (await patch(current, nicknameKey, nicknameBody).expect(200)).body;
    await legacy.app.close();
    legacy = undefined;
    legacy = await open(baseline, config);
    await request(legacy.app.getHttpServer()).get('/readyz').expect(200);
    await patch(legacy, nicknameKey, nicknameBody).expect(400);
    const legacyKey = key(), legacyBody = { version: 2, school: null };
    const legacySaved = (await patch(legacy, legacyKey, legacyBody).expect(200)).body;
    assert.deepEqual((await patch(current, legacyKey, legacyBody).expect(200)).body, legacySaved);
    assert.deepEqual((await patch(current, nicknameKey, nicknameBody).expect(200)).body, saved);
    assert.equal((await patch(current, nicknameKey, { ...nicknameBody, nickname: '不同' }).expect(409)).body.error.code, 'IDEMPOTENCY_CONFLICT');
    await patch(current, key(), { version: 2, nickname: '迟到' }).expect(409);
    assert.equal((await migrate({ root, env })).code, 0, '重复迁移失败');
    assert.deepEqual(await history(), expandedHistory);
    const final = (await get(current).expect(200)).body.data;
    assert.deepEqual({ nickname: final.nickname, school: final.school, grade: final.grade, version: final.version },
      { nickname: nicknameBody.nickname, school: null, grade: '一年级', version: 3 });
    console.log('PASS 昵称迁移：锁冲突安全停止、带数据升级、旧版读写、回执跨版本重放、重复部署保留数据');
  } finally {
    try { await current?.app.close(); }
    finally { await legacy?.app.close(); }
  }
}

let instance;
try {
  assert.ok(process.argv[2], '请传入已构建的旧版 server 目录');
  instance = await startInstance({ controlSocketTimeoutMs: 180000 });
  await verify(instance, resolve(process.argv[2]));
} catch {
  console.error('FAIL 昵称迁移旧版兼容验证。请检查基线构建、独占数据库与迁移状态；不输出原始异常或请求。');
  process.exitCode = 1;
} finally {
  await instance?.dispose();
}
