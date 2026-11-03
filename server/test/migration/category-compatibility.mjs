import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import request from 'supertest';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate } from '../../scripts/db/command.mjs';

// 额外的真实旧版本验证：node test/migration/category-compatibility.mjs <旧 main 的 server 构建目录>
const root = fileURLToPath(new URL('../../', import.meta.url));
const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
const previous = new Map(vars.map((name) => [name, process.env[name]]));
let app, instance;
try {
  assert.ok(process.argv[2], '须指定独立构建的旧 main server 目录');
  const baseline = resolve(process.argv[2]);
  const artifact = await readFile(resolve(baseline, 'dist/app.module.js'));
  assert.ok(artifact.toString().includes('AuthModule')); assert.ok(!artifact.toString().includes('CategoriesModule'));
  const baselineRequire = createRequire(resolve(baseline, 'package.json'));
  const { Test } = await import(pathToFileURL(baselineRequire.resolve('@nestjs/testing')).href);
  const code = (file) => import(pathToFileURL(resolve(baseline, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  instance = await startInstance();
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  assert.equal((await migrate({ root: baseline, env })).code, 0, '旧版本迁移失败');
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let oldClient;
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
    oldClient = app.get(PrismaService);
  }
  await open();
  const userId = randomBytes(16).toString('hex');
  const hash = await app.get(PasswordHasher).hash('old category compatibility password');
  await oldClient.user.create({ data: { id: userId, account: 'old_category_user', passwordHash: hash } });
  const login = async (account) => {
    const response = await request(app.getHttpServer()).post('/auth/login')
      .set('Idempotency-Key', randomBytes(24).toString('base64url'))
      .send({ account, password: 'old category compatibility password' });
    assert.equal(response.status, 200); return response.body.data.token;
  };
  const token = await login('old_category_user');
  const me = () => request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
  assert.equal((await me()).status, 200);
  const before = await request(app.getHttpServer()).get('/categories').set('Authorization', `Bearer ${token}`);
  assert.equal(before.status, 404);
  const userBefore = JSON.stringify(await instance.query(database, 'SELECT * FROM users WHERE id=?', [userId]));
  const upgraded = await migrate({ root, env }); assert.equal(upgraded.code, 0, upgraded.output);
  assert.equal(JSON.stringify(await instance.query(database, 'SELECT * FROM users WHERE id=?', [userId])), userBefore);
  const categoryId = randomBytes(16).toString('hex');
  await instance.query(database,
    "INSERT INTO categories(id,user_id,name,icon,direction,updated_at) VALUES (?,?,'新版本人工分类','food','expense',NOW(3))", [categoryId, userId]);
  const categoryBefore = JSON.stringify(await instance.query(database, 'SELECT * FROM categories'));
  const historyBefore = JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name'));
  assert.equal((await me()).status, 200);
  await oldClient.user.update({ where: { id: userId }, data: { account: 'old_category_after' } });
  await login('old_category_after');
  await app.close(); app = undefined; await open();
  assert.equal((await me()).status, 200);
  await login('old_category_after');
  assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
  assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
  assert.equal(JSON.stringify(await instance.query(database, 'SELECT * FROM categories')), categoryBefore);
  assert.equal(JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name')), historyBefore);
  console.log('PASS 实际旧 main 的登录/鉴权/用户读写在分类迁移后及重启后仍可用，新分类与迁移历史不变');
  console.log('DEMO 修改前 /categories HTTP=' + before.status);
  console.log('BASELINE app.module.js SHA256=' + createHash('sha256').update(artifact).digest('hex'));
} catch {
  console.error('FAIL 分类旧版本兼容测试；未输出驱动异常、令牌或数据库凭据'); process.exitCode = 1;
} finally {
  await app?.close(); await instance?.dispose();
  for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
}
