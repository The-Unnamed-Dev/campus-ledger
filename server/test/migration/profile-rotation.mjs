import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readdir, rm } from 'node:fs/promises';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import { migrate, command } from '../../scripts/db/command.mjs';

export async function profileRotationChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)));
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const id = () => randomBytes(16).toString('hex'), key = () => randomBytes(24).toString('base64url');
  const database = await instance.createDatabase();
  const volume = resolve(root, '../..', `.profile-rotation-${id()}`);
  const env = { ...process.env, NODE_ENV: 'test', PORT: '3001', DATABASE_URL: instance.url(database),
    AVATAR_STORAGE_ROOT: volume, AVATAR_STORAGE_CAPACITY_BYTES: '33554432', AVATAR_STORAGE_PERSISTENT: 'confirmed' };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  assert.equal((await migrate({ root, env })).code, 0);
  env.DATABASE_URL = await instance.runtimeUrl(database);
  env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  let app, prisma, token;
  const v1 = randomBytes(32), v2 = randomBytes(32), v3 = randomBytes(32);
  async function open(keys, activeKeyId = 'v2') {
    await app?.close(); app = undefined;
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG)
      .useValue({ mode: 'disabled', activeKeyId, keys: new Map(keys) }).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init(); prisma = app.get(PrismaService);
  }
  const patchKey = key(), avatarKey = key();
  const patch = (version, operation = key()) => request(app.getHttpServer()).patch('/users/me')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', operation).send({ version, school: '轮换测试' });
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toBuffer();
  const upload = (version, operation = key()) => request(app.getHttpServer()).put('/users/me/avatar')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', operation).set('X-Profile-Version', String(version))
    .set('Content-Type', 'image/png').send(png);
  const state = async () => JSON.stringify({ profiles: await prisma.userProfile.findMany(),
    requests: await prisma.profileRequest.findMany({ orderBy: { id: 'asc' } }), resources: await prisma.avatarResource.findMany({ orderBy: { id: 'asc' } }),
    volume: (await prisma.avatarVolume.findMany()).map((row) => ({ ...row, reserved: String(row.reserved) })), files: (await readdir(volume)).sort() });
  try {
    assert.equal((await command(process.execPath, [join(root, 'scripts/avatar-storage.mjs'), 'init'], { cwd: root, env, timeout: 15000 })).code, 0);
    await open([['v1', v1]], 'v1');
    await prisma.user.create({ data: { id: id(), account: 'rotation_profile', passwordHash: await app.get(PasswordHasher).hash('rotation fixture password') } });
    const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key())
      .send({ account: 'rotation_profile', password: 'rotation fixture password' });
    assert.equal(login.status, 200); token = login.body.data.token;
    assert.equal((await patch(0, patchKey)).status, 200); assert.equal((await upload(1, avatarKey)).status, 200);
    await check('资料与头像：旧会话跨正常轮换直接写入，活动版本自行登记且旧回执仍可确认', async () => {
      await open([['v1', v1], ['v2', v2]]);
      assert.equal((await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`)).status, 200);
      assert.equal(await prisma.authKeyVersion.findUnique({ where: { id: 'v2' } }), null);
      const authEvents = await prisma.authRateEvent.count();
      // No login or other authentication ingress is called after rebuilding the application.
      assert.equal((await patch(2)).status, 200); assert.equal((await upload(3)).status, 200);
      await open([['v1', v1], ['v2', v2], ['v3', v3]], 'v3');
      assert.equal(await prisma.authKeyVersion.findUnique({ where: { id: 'v3' } }), null);
      assert.equal((await upload(4)).status, 200); assert.equal((await patch(5)).status, 200);
      assert.equal(await prisma.authRateEvent.count(), authEvents);
      const before = await state();
      assert.equal((await patch(0, patchKey)).status, 200); assert.equal((await upload(1, avatarKey)).status, 200);
      assert.equal(await state(), before);
      for (const receipt of await prisma.profileRequest.findMany()) {
        const version = await prisma.authKeyVersion.findUniqueOrThrow({ where: { id: receipt.keyId } });
        assert.ok(version.retainUntil >= receipt.expiresAt);
      }
      const future = new Date(Date.now() + 30 * 86400000);
      await prisma.authKeyVersion.update({ where: { id: 'v3' }, data: { retainUntil: future } });
      assert.equal((await patch(6)).status, 200);
      assert.equal((await prisma.authKeyVersion.findUniqueOrThrow({ where: { id: 'v3' } })).retainUntil.getTime(), future.getTime());
    });
    await check('资料与头像：缺失保留版本、旧版本同名换钥和活动版本同名换钥均失败关闭且无副作用', async () => {
      for (const keys of [[['v2', v2], ['v3', v3]], [['v1', randomBytes(32)], ['v2', v2], ['v3', v3]], [['v1', v1], ['v2', v2], ['v3', randomBytes(32)]]]) {
        await open(keys, 'v3');
        const before = await state();
        for (const response of [await patch(7), await upload(7), await patch(0, patchKey), await upload(1, avatarKey)]) {
          assert.equal(response.status, 503); assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
        }
        assert.equal(await state(), before);
      }
    });
    await check('保留期真正结束后允许移除旧版本，过期资料与头像操作不能重新授权', async () => {
      await prisma.profileRequest.updateMany({ where: { keyId: 'v1' }, data: { expiresAt: new Date(0) } });
      await prisma.authKeyVersion.update({ where: { id: 'v1' }, data: { retainUntil: new Date(0) } });
      // Authentication receipts/rate windows are explicitly expired in this owned fixture too.
      await prisma.authRequest.updateMany({ where: { keyId: 'v1' }, data: { expiresAt: new Date(0) } });
      await prisma.authRateEvent.deleteMany();
      await open([['v2', v2], ['v3', v3]], 'v3');
      assert.equal((await patch(7)).status, 200); assert.equal((await upload(8)).status, 200);
      assert.equal((await patch(0, patchKey)).status, 404); assert.equal((await upload(1, avatarKey)).status, 404);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    assert.equal(dirname(volume), resolve(root, '../..')); assert.ok(volume.startsWith(resolve(root, '../..', '.profile-rotation-')));
    await rm(volume, { recursive: true, force: true });
  }
}
