import 'reflect-metadata';
import assert from 'node:assert/strict';
import { access, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import request from 'supertest';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate } from '../../scripts/db/command.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url)), base = join(root, 'test/migration');
let app, instance, scratch;
const previous = new Map(Object.entries(process.env));
async function removeScratch() {
  if (dirname(scratch) !== base || !basename(scratch).startsWith('.work-profile-compat-')) throw new Error('兼容目录归属不符');
  await rm(scratch, { recursive: true, force: true });
}
try {
  if (!process.argv[2]) throw new Error('必须提供真实旧后端构建目录');
  const baseline = resolve(process.argv[2]);
  await access(join(baseline, 'dist/app.module.js'));
  const artifact = await readFile(join(baseline, 'dist/app.module.js'), 'utf8');
  assert.ok(artifact.includes('AuthModule') && !artifact.includes('UsersModule'), '需要资料实现前的认证版本');
  const oldRequire = createRequire(join(baseline, 'package.json'));
  const { Test } = await import(pathToFileURL(oldRequire.resolve('@nestjs/testing')));
  const oldCode = (file) => import(pathToFileURL(join(baseline, 'dist', file)));
  const { AppModule } = await oldCode('app.module.js');
  const { configureApp } = await oldCode('bootstrap.js');
  const { AUTH_CONFIG } = await oldCode('auth/auth-config.js');
  const { PrismaService } = await oldCode('prisma/prisma.service.js');
  const { PasswordHasher } = await oldCode('auth/password-hasher.js');
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  instance = await startInstance();
  const database = await instance.createDatabase();
  scratch = await mkdtemp(join(base, '.work-profile-compat-'));
  await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
  await cp(join(baseline, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
  await cp(join(baseline, 'prisma/migrations'), join(scratch, 'migrations'), { recursive: true });
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  assert.equal((await migrate({ root, config: join(scratch, 'prisma.config.ts'), env })).code, 0);
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
  }
  await open();
  const prisma = app.get(PrismaService), userId = randomBytes(16).toString('hex');
  await prisma.user.create({ data: { id: userId, account: 'profile_compat_fixture',
    passwordHash: await app.get(PasswordHasher).hash('compatible account password') } });
  const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', randomBytes(24).toString('base64url'))
    .send({ account: 'profile_compat_fixture', password: 'compatible account password' });
  assert.equal(login.status, 200);
  const token = login.body.data.token;
  const before = await instance.query(database, 'SELECT id,account,password_hash,enabled,security_version FROM users WHERE id=?', [userId]);
  const upgraded = await migrate({ root, env }); assert.equal(upgraded.code, 0, upgraded.output);
  assert.deepEqual(await instance.query(database, 'SELECT id,account,password_hash,enabled,security_version FROM users WHERE id=?', [userId]), before);
  await instance.query(database, 'INSERT INTO user_profiles(user_id,school,grade,version) VALUES(?,?,?,?)', [userId, '兼容测试学校', '一年级', 1]);
  for (let restart = 0; restart < 2; restart++) {
    assert.equal((await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`)).status, 200);
    assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
    assert.equal((await request(app.getHttpServer()).get('/users/me').set('Authorization', `Bearer ${token}`)).status, 404);
    await app.close(); app = undefined;
    if (restart === 0) await open();
  }
  assert.deepEqual(await instance.query(database, 'SELECT id,account,password_hash,enabled,security_version FROM users WHERE id=?', [userId]), before);
  assert.equal((await instance.query(database, 'SELECT school FROM user_profiles WHERE user_id=?', [userId]))[0].school, '兼容测试学校');
  console.log('PASS 实际 b29732e 认证服务：带用户/会话升级资料 schema 后保持运行，重启后旧会话仍有效，资料与认证数据不变');
} catch {
  console.error('FAIL 资料 schema 旧认证服务兼容检查；未输出用户数据、秘密或原始异常'); process.exitCode = 1;
} finally {
  try { await app?.close(); }
  finally {
    try { await instance?.dispose(); }
    finally {
      if (scratch) await removeScratch();
      for (const name of Object.keys(process.env)) if (!previous.has(name)) delete process.env[name];
      for (const [name, value] of previous) process.env[name] = value;
    }
  }
}
