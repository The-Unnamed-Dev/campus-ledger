import 'reflect-metadata';
import assert from 'node:assert/strict';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import request from 'supertest';
import mariadb from 'mariadb';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate } from '../../scripts/db/command.mjs';

// 显式接收实际旧版本构建目录，不下载旧版本、不把模拟 Controller 当旧服务。
const root = fileURLToPath(new URL('../../', import.meta.url));
const base = resolve(root, 'test/migration');
let instance, app, scratch;
async function removeScratch(path) {
  if (dirname(resolve(path)) !== base || !basename(path).startsWith('.work-compat-')) throw new Error('兼容夹具目录归属不符');
  await rm(path, { recursive: true, force: true, maxRetries: 5 });
}
const previous = new Map(['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'AUTH_DELIVERY_MODE', 'AUTH_HMAC_ACTIVE_KEY_ID', 'AUTH_HMAC_KEYS'].map((name) => [name, process.env[name]]));
try {
  if (!process.argv[2]) throw new Error('必须提供由旧 main 构建的目录（含 dist 与 node_modules）');
  const baseline = resolve(process.argv[2]);
  // 旧模块、HTTP 适配器和异常必须共享旧目录的 NestJS 类型身份；独立 npm ci 不能混用当前依赖。
  await access(resolve(baseline, 'node_modules/@nestjs/testing/package.json'));
  const baselineRequire = createRequire(resolve(baseline, 'package.json'));
  const { Test } = await import(pathToFileURL(baselineRequire.resolve('@nestjs/testing')).href);
  let artifact = await readFile(resolve(baseline, 'dist/app.module.js'), 'utf8');
  assert.ok(!artifact.includes('LedgerModule'), '应使用记账模块落地前的旧服务构建产物');
  artifact = artifact.replaceAll('AuthModule', 'LegacyAuth');
  assert.ok(!artifact.includes('AuthModule'), '应使用账号实现前的真实骨架');
  const { AppModule } = await import(pathToFileURL(resolve(baseline, 'dist/app.module.js')).href);
  const { configureApp } = await import(pathToFileURL(resolve(baseline, 'dist/bootstrap.js')).href);
  const { PrismaService } = await import(pathToFileURL(resolve(baseline, 'dist/prisma/prisma.service.js')).href);
  const { APP_CONFIG } = await import(pathToFileURL(resolve(baseline, 'dist/config/env.js')).href);
  instance = await startInstance();
  const database = await instance.createDatabase();
  scratch = await mkdtemp(join(base, '.work-compat-'));
  await cp(resolve(base, 'fixtures'), scratch, { recursive: true });
  const fixtureSchema = await readFile(join(scratch, 'schema.prisma'), 'utf8');
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  const runMigration = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
  const initialMigration = await runMigration();
  assert.equal(initialMigration.code, 0, initialMigration.output);
  await instance.query(database, 'INSERT INTO migration_probe VALUES (1, ?)', ['迁移前人工数据']);
  const runtime = new URL(await instance.runtimeUrl(database));
  const publicKey = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  // 模拟已部署旧服务的既有认证环境。新应用的未预热握手由注册集成套件独立验证。
  const warm = await mariadb.createConnection({ host: runtime.hostname, port: Number(runtime.port),
    user: decodeURIComponent(runtime.username), password: decodeURIComponent(runtime.password), database,
    cachingRsaPublicKey: publicKey, allowPublicKeyRetrieval: false, connectTimeout: 2000, socketTimeout: 5000 });
  await warm.query('SELECT 1'); await warm.end();
  const authSecret = randomBytes(32).toString('base64url');
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = runtime.toString();
  process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey;
  process.env.AUTH_DELIVERY_MODE = 'test'; process.env.AUTH_HMAC_ACTIVE_KEY_ID = 'compat';
  process.env.AUTH_HMAC_KEYS = JSON.stringify({ compat: authSecret });
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); app.useLogger(process.env.COMPAT_VERBOSE === '1' ? ['error', 'warn'] : false); configureApp(app); await app.init();
  }
  await open();
  const loaded = app.get(APP_CONFIG);
  assert.ok(loaded.db.user === decodeURIComponent(runtime.username), '旧配置未使用本次运行时账号');
  assert.ok(loaded.db.password === decodeURIComponent(runtime.password), '旧配置未使用本次运行时凭据');
  assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
  const oldAuthProbe = await request(app.getHttpServer()).post('/auth/registration-challenges').send({});
  assert.ok([400, 401, 422, 503].includes(oldAuthProbe.status), `旧登录接口返回异常状态 ${oldAuthProbe.status}`);
  await cp(resolve(root, 'prisma/migrations'), join(scratch, 'migrations'), { recursive: true });
  const fixtureModel = fixtureSchema.indexOf('model MigrationProbe');
  assert.ok(fixtureModel >= 0);
  await writeFile(join(scratch, 'schema.prisma'),
    await readFile(resolve(root, 'prisma/schema.prisma'), 'utf8') + '\n' + fixtureSchema.slice(fixtureModel), 'utf8');
  const businessMigration = await runMigration();
  assert.equal(businessMigration.code, 0, businessMigration.output);
  const { PasswordHasher, scryptEngine } = await import(pathToFileURL(resolve(root, 'dist/auth/password-hasher.js')).href);
  const userId = randomBytes(16).toString('hex');
  const passwordHash = await new PasswordHasher(scryptEngine).hash('Compat9!fixture');
  await instance.query(database, 'INSERT INTO users(id, account, password_hash) VALUES (?, ?, ?)', [userId, 'compat_user', passwordHash]);
  await instance.query(database, 'INSERT INTO user_contacts(id, user_id, type, contact, verified_at) VALUES (?, ?, ?, ?, ?)',
    [randomBytes(16).toString('hex'), userId, 'email', 'compat@example.com', new Date()]);
  const now = new Date();
  const contactId = (await instance.query(database, 'SELECT id FROM user_contacts WHERE user_id=?', [userId]))[0].id;
  const sessionId = randomBytes(16).toString('hex');
  const challengeId = randomBytes(16).toString('hex');
  const authRequestId = randomBytes(16).toString('hex');
  const keyId = 'compat';
  const fingerprint = createHash('sha256').update(Buffer.from(authSecret, 'base64url')).digest('hex');
  const tokenHash = randomBytes(32).toString('hex');
  await instance.query(database, 'INSERT INTO auth_key_versions(id, fingerprint, retain_until) VALUES (?, ?, ?)', [keyId, fingerprint, new Date(now.getTime() + 86400000)]);
  await instance.query(database, 'INSERT INTO auth_sessions(id, user_id, token_hash, security_version, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [sessionId, userId, tokenHash, 0, now, new Date(now.getTime() + 86400000), now]);
  await instance.query(database, 'INSERT INTO auth_challenges(id, purpose, account, contact_type, contact, key_id, secret_digest, state, created_at, expires_at, activation_deadline, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [challengeId, 'registration', 'compat_user', 'email', 'compat@example.com', keyId, fingerprint, 'active', now, new Date(now.getTime() + 3600000), new Date(now.getTime() + 900000), userId]);
  await instance.query(database, 'INSERT INTO auth_requests(id, key_hash, operation, key_id, fingerprint, state, owner_token, lease_until, status_code, result_code, result, challenge_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [authRequestId, randomBytes(32).toString('hex'), 'compat_probe', keyId, fingerprint, 'succeeded', randomBytes(16).toString('hex'), new Date(now.getTime() + 60000), 200, 'OK', JSON.stringify({ preserved: true }), challengeId, userId, now, new Date(now.getTime() + 86400000)]);
  const rateBucketId = randomBytes(32).toString('hex');
  await instance.query(database, 'INSERT INTO auth_rate_buckets(id, key_id) VALUES (?, ?)', [rateBucketId, keyId]);
  await instance.query(database, 'INSERT INTO auth_rate_events(id, bucket_id, kind, created_at) VALUES (?, ?, ?, ?)', [randomBytes(16).toString('hex'), rateBucketId, 'compat', now]);
  await app.close();
  process.env.DATABASE_URL = (await instance.runtimeUrl(database)).toString();
  await open();
  const oldLogin = await request(app.getHttpServer()).post('/auth/login')
    .set('Idempotency-Key', randomBytes(16).toString('hex'))
    .send({ account: 'compat_user', password: 'Compat9!fixture' });
  assert.equal(oldLogin.status, 200, `旧登录接口返回异常状态 ${oldLogin.status}`);
  const history = JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations'));
  assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
  assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
  const oldClient = app.get(PrismaService);
  await oldClient.$executeRaw`UPDATE migration_probe SET value = ${'旧客户端仍可操作人工探针'} WHERE id=1`;
  assert.equal((await oldClient.$queryRaw`SELECT value FROM migration_probe WHERE id=1`)[0].value, '旧客户端仍可操作人工探针');
  await app.close(); await open();
  assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
  assert.equal(JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations')), history);
  assert.equal((await instance.query(database, 'SELECT password_hash FROM users WHERE id=?', [userId]))[0].password_hash, passwordHash);
  assert.equal((await instance.query(database, 'SELECT id FROM user_contacts WHERE user_id=?', [userId]))[0].id, contactId);
  assert.equal((await instance.query(database, 'SELECT token_hash FROM auth_sessions WHERE id=?', [sessionId]))[0].token_hash, tokenHash);
  assert.equal((await instance.query(database, 'SELECT user_id FROM auth_challenges WHERE id=?', [challengeId]))[0].user_id, userId);
  assert.equal((await instance.query(database, 'SELECT result FROM auth_requests WHERE id=?', [authRequestId]))[0].result.preserved, true);
  assert.equal((await instance.query(database, 'SELECT key_id FROM auth_rate_buckets WHERE id=?', [rateBucketId]))[0].key_id, keyId);
  console.log('PASS 实际旧骨架在新 schema 和人工数据上持续运行并重启；存活/就绪正常，历史和新增数据不变');
  console.log(`BASELINE app.module.js SHA256=${createHash('sha256').update(artifact).digest('hex')}`);
} catch (error) {
  console.error('FAIL 旧版本兼容验证；未输出原始驱动异常或凭据');
  const frame = error.stack?.split('\n').find((line) => line.includes('compatibility.mjs:'));
  if (frame) console.error(frame.trim());
  process.exitCode = 1;
} finally {
  try { await app?.close(); }
  finally {
    try { await instance?.dispose(); }
    finally {
      try { if (scratch) await removeScratch(scratch); }
      finally {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
      }
    }
  }
}
