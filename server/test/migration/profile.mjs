import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, readdir, cp, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { command, migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

export async function profileChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)));
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { UsersService } = await code('users/users.service.js');
  const { AvatarStorage } = await code('users/avatar-storage.js');
  const { AvatarDecoder } = await code('users/avatar-decoder.js');
  const storagePath = resolve(root, '../..', `.profile-test-${id()}`), backup = `${storagePath}-backup`;
  let database = await instance.createDatabase();
  const environment = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database),
    AVATAR_STORAGE_ROOT: storagePath, AVATAR_STORAGE_PERSISTENT: 'confirmed', AVATAR_STORAGE_CAPACITY_BYTES: '33554432' };
  const migration = await migrate({ root, env: environment });
  assert.equal(migration.code, 0, migration.output);
  environment.DATABASE_URL = await instance.runtimeUrl(database);
  environment.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const previous = new Map(Object.keys(environment).map((name) => [name, process.env[name]]));
  Object.assign(process.env, environment);
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let app, prisma, users, storage;
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
    prisma = app.get(PrismaService); users = app.get(UsersService); storage = app.get(AvatarStorage);
  }
  const auth = (call, token) => call.set('Authorization', `Bearer ${token}`);
  const get = (token) => auth(request(app.getHttpServer()).get('/users/me'), token);
  const patch = (token, data, operation = key()) => auth(request(app.getHttpServer()).patch('/users/me'), token)
    .set('Idempotency-Key', operation).send(data);
  const upload = (token, bytes, version, operation = key(), mime = 'image/png') =>
    auth(request(app.getHttpServer()).put('/users/me/avatar'), token).set('Idempotency-Key', operation)
      .set('X-Profile-Version', String(version)).set('Content-Type', mime).send(bytes);
  const avatar = (token, resource) => auth(request(app.getHttpServer()).get(resource ?? '/users/me/avatar'), token);
  const makeUser = async () => {
    const account = `p_${id().slice(0, 20)}`, password = 'profile integration password';
    const user = await prisma.user.create({ data: { id: id(), account, passwordHash: await app.get(PasswordHasher).hash(password) } });
    const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account, password });
    assert.equal(login.status, 200, '资料测试真实登录失败');
    return { userId: user.id, token: login.body.data.token };
  };
  let person, other, png, currentUrl;
  async function removeOwned(path) {
    if (dirname(path) !== resolve(root, '../..') || !path.startsWith(resolve(root, '../..', '.profile-test-'))) throw new Error('未知测试目录');
    await rm(path, { recursive: true, force: true });
  }
  try {
    await open();
    const init = await command(process.execPath, [join(root, 'scripts/avatar-storage.mjs'), 'init'],
      { cwd: dirname(root), env: environment, timeout: 15000 });
    assert.equal(init.code, 0, init.output);
    person = await makeUser(); other = await makeUser();
    png = await sharp({ create: { width: 700, height: 500, channels: 3, background: '#123456' } }).png().toBuffer();
    await check('资料真实 HTTP：本人读取、字段白名单、省略/清空与回执重放', async () => {
      const initial = await get(person.token); assert.equal(initial.status, 200);
      assert.deepEqual(initial.body.data, { userId: person.userId, account: initial.body.data.account,
        nickname: null, school: null, grade: null, version: 0, avatarUrl: null });
      assert.ok(!JSON.stringify(initial.body).includes('password'));
      for (const field of ['userId', 'role', 'enabled', 'account']) assert.equal((await patch(person.token, { version: 0, [field]: other.userId })).status, 400);
      const operation = key(), body = { version: 0, school: ' 同济大学 ', grade: '一年级', nickname: ' 青禾😀 ' };
      const saved = await patch(person.token, body, operation); assert.equal(saved.status, 200);
      assert.equal((await patch(other.token, { version: 0, school: '本用户' }, operation)).status, 409);
      assert.equal((await upload(person.token, png, 1, operation)).status, 409);
      assert.deepEqual((await patch(person.token, body, operation)).body, saved.body);
      assert.deepEqual((await patch(person.token, { ...body, nickname: '青禾😀' }, operation)).body, saved.body);
      assert.equal((await patch(person.token, { ...body, nickname: '别名' }, operation)).body.error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal((await patch(person.token, { ...body, school: '改变' }, operation)).status, 409);
      assert.equal((await patch(person.token, { version: 1, school: null })).status, 200);
      const after = (await get(person.token)).body.data;
      assert.equal(after.school, null); assert.equal(after.grade, '一年级'); assert.equal(after.version, 2);
      assert.equal(after.nickname, '青禾😀');
      const otherProfile = (await get(other.token)).body.data;
      assert.equal(otherProfile.grade, null); assert.equal(otherProfile.nickname, null);
      assert.equal((await patch(other.token, { version: 0, nickname: '青禾😀' })).status, 200);
      assert.equal((await get(other.token)).body.data.nickname, '青禾😀');
    });
    await check('资料真实 MySQL：并发版本冲突及事务内再次授权', async () => {
      const responses = await Promise.all([patch(person.token, { version: 2, grade: '二年级' }),
        patch(person.token, { version: 2, grade: '三年级' })]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
      const identity = await app.get((await code('auth/session.service.js')).SessionService).authenticate(person.token);
      await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${person.token}`);
      await assert.rejects(users.patch(identity, key(), { version: 3, grade: '越权' }), (error) => error.getStatus() === 401);
      assert.equal((await get(person.token)).status, 401);
      // A second real login restores access; no public test identity shortcut is introduced.
      const account = (await prisma.user.findUniqueOrThrow({ where: { id: person.userId } })).account;
      const logged = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account, password: 'profile integration password' });
      assert.equal(logged.status, 200); person.token = logged.body.data.token;
    });
    await check('头像真实解码、私有读取、越权拒绝和重复上传不增文件', async () => {
      const operation = key();
      const saved = await upload(person.token, png, 3, operation); assert.equal(saved.status, 200, JSON.stringify(saved.body));
      currentUrl = (await get(person.token)).body.data.avatarUrl;
      const bytes = await avatar(person.token, currentUrl); assert.equal(bytes.status, 200);
      const meta = await sharp(bytes.body).metadata(); assert.equal(meta.format, 'png'); assert.equal(meta.width, 512);
      assert.equal(bytes.headers['cache-control'], 'no-store');
      assert.equal((await avatar(other.token, currentUrl)).status, 404);
      const files = (await readdir(storagePath)).sort();
      assert.deepEqual((await upload(person.token, png, 3, operation)).body, saved.body);
      assert.deepEqual((await readdir(storagePath)).sort(), files);
      assert.equal((await upload(person.token, png, 4, key(), 'image/jpeg')).status, 400);
      assert.equal((await upload(person.token, Buffer.from('not an image'), 4)).status, 400);
      assert.equal((await get(person.token)).body.data.avatarUrl, currentUrl);
    });
    await check('头像写盘失败、容量不足及提交未知均保留旧图，可原请求确认', async () => {
      const oldPublish = storage.publish.bind(storage);
      storage.publish = async () => { throw new Error('SYNTHETIC_PRIVATE_FS_PATH'); };
      try { assert.equal((await upload(person.token, png, 4)).status, 500); }
      finally { storage.publish = oldPublish; }
      assert.equal((await get(person.token)).body.data.avatarUrl, currentUrl);
      const previousCapacity = process.env.AVATAR_STORAGE_CAPACITY_BYTES;
      process.env.AVATAR_STORAGE_CAPACITY_BYTES = '2097152';
      try { assert.equal((await upload(person.token, png, 4)).status, 503); }
      finally { process.env.AVATAR_STORAGE_CAPACITY_BYTES = previousCapacity; }
      const oldTransaction = prisma.$transaction.bind(prisma);
      let calls = 0;
      prisma.$transaction = async (...args) => {
        const result = await oldTransaction(...args);
        calls++;
        // authenticate, reservation, checksum persistence, final commit; fail AFTER that commit.
        if (calls === 4) throw new Error('SYNTHETIC_PRIVATE_COMMIT_DETAIL');
        return result;
      };
      const operation = key();
      try { assert.equal((await upload(person.token, png, 4, operation)).status, 503); }
      finally { prisma.$transaction = oldTransaction; }
      const confirmed = await upload(person.token, png, 4, operation);
      assert.equal(confirmed.status, 200); assert.equal(confirmed.body.data.version, 5);
      currentUrl = (await get(person.token)).body.data.avatarUrl;
      assert.equal((await avatar(person.token, currentUrl)).status, 200);
    });
    await check('慢头像请求不能覆盖已保存的新资料版本', async () => {
      const decoder = app.get(AvatarDecoder), originalDecode = decoder.decode.bind(decoder);
      let signalStarted, release;
      const started = new Promise((r) => { signalStarted = r; });
      const gate = new Promise((r) => { release = r; });
      decoder.decode = async (...args) => { signalStarted(); await gate; return originalDecode(...args); };
      const pending = upload(person.token, png, 5).then((r) => r);
      try {
        await started;
        assert.equal((await patch(person.token, { version: 5, grade: '并发新版本' })).status, 200);
        release(); assert.equal((await pending).status, 409);
        const current = (await get(person.token)).body.data;
        assert.equal(current.version, 6); assert.equal(current.avatarUrl, currentUrl);
      } finally { release(); decoder.decode = originalDecode; }
    });
    await check('头像提交前数据库失败可按原操作恢复，解码期间撤销则拒绝关联', async () => {
      const originalTransaction = prisma.$transaction.bind(prisma);
      let calls = 0;
      prisma.$transaction = async (...args) => {
        calls++;
        if (calls === 4) throw new Error('synthetic failure before commit');
        return originalTransaction(...args);
      };
      const operation = key();
      try { assert.equal((await upload(person.token, png, 6, operation)).status, 503); }
      finally { prisma.$transaction = originalTransaction; }
      assert.equal((await get(person.token)).body.data.avatarUrl, currentUrl);
      const pending = await prisma.avatarResource.findFirstOrThrow({ where: { userId: person.userId, state: 'reserved' }, orderBy: { createdAt: 'desc' } });
      await prisma.profileRequest.update({ where: { id: pending.requestId }, data: { createdAt: new Date(Date.now() - 31000) } });
      assert.equal((await upload(person.token, png, 6, operation)).status, 200);
      currentUrl = (await get(person.token)).body.data.avatarUrl;
      const decoder = app.get(AvatarDecoder), originalDecode = decoder.decode.bind(decoder);
      let signalStarted, release;
      const started = new Promise((r) => { signalStarted = r; });
      const gate = new Promise((r) => { release = r; });
      decoder.decode = async (...args) => { signalStarted(); await gate; return originalDecode(...args); };
      const uploading = upload(person.token, png, 7).then((r) => r);
      try {
        await started;
        await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${person.token}`);
        release(); assert.equal((await uploading).status, 401);
      } finally { release(); decoder.decode = originalDecode; }
      const account = (await prisma.user.findUniqueOrThrow({ where: { id: person.userId } })).account;
      const login = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account, password: 'profile integration password' });
      assert.equal(login.status, 200); person.token = login.body.data.token;
      const current = (await get(person.token)).body.data;
      assert.equal(current.avatarUrl, currentUrl); assert.equal(current.version, 7);
    });
    await check('头像重启持久性、一致备份恢复及孤儿清理不误删当前引用', async () => {
      await app.close(); app = undefined;
      // Stop all writers, snapshot the owned DB rows and volume as one recovery set.
      const order = ['users', 'user_contacts', 'auth_sessions', 'auth_challenges', 'auth_requests',
        'auth_key_versions', 'auth_rate_buckets', 'auth_rate_events', 'profile_requests',
        'avatar_volumes', 'avatar_resources', 'user_profiles'];
      const snapshot = new Map();
      for (const table of order) snapshot.set(table, await instance.query(database, `SELECT * FROM ${table}`));
      await cp(storagePath, backup, { recursive: true });
      const imageId = currentUrl.split('/').at(-1), file = join(storagePath, `${imageId}.png`);
      const original = await readFile(file), corrupted = Buffer.from(original);
      corrupted[16] ^= 1; // Preserve PNG signature: integrity validation must detect body damage too.
      await writeFile(file, corrupted);
      await open(); assert.equal((await avatar(person.token, currentUrl)).status, 503);
      assert.equal((await get(person.token)).body.data.avatarUrl, currentUrl);
      await app.close(); app = undefined;
      const restored = await instance.createDatabase();
      assert.equal((await migrate({ root, env: { ...environment, DATABASE_URL: instance.url(restored) } })).code, 0);
      for (const [table, rows] of snapshot) for (const row of rows) {
        const fields = Object.keys(row);
        assert.ok(fields.every((field) => /^[a-z_]+$/.test(field)));
        const values = fields.map((field) => row[field] !== null && typeof row[field] === 'object' &&
          !(row[field] instanceof Date) && !Buffer.isBuffer(row[field]) ? JSON.stringify(row[field]) : row[field]);
        await instance.query(restored, `INSERT INTO ${table} (${fields.map((field) => `\`${field}\``).join(',')}) VALUES (${fields.map(() => '?').join(',')})`, values);
      }
      database = restored;
      process.env.DATABASE_URL = await instance.runtimeUrl(database);
      await cp(join(backup, `${imageId}.png`), file);
      await open(); assert.deepEqual((await avatar(person.token, currentUrl)).body, original);
      await instance.query(database, 'UPDATE avatar_resources SET retain_until=UTC_TIMESTAMP(3)-INTERVAL 1 DAY');
      await instance.query(database, 'UPDATE profile_requests SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 DAY');
      const config = await storage.config();
      const cleaned = await users.collect(config); assert.ok(cleaned >= 1);
      assert.equal((await avatar(person.token, currentUrl)).status, 200);
      assert.equal(await users.collect(config), 0);
      const resources = await prisma.avatarResource.findMany({ where: { state: { not: 'deleted' } } });
      assert.equal(resources.length, 1); assert.equal(resources[0].id, imageId);
    });
    await check('超过 100 个较早当前头像不阻塞孤儿回收，配额恢复且当前文件不误删', async () => {
      const config = await storage.config();
      const imageId = currentUrl.split('/').at(-1);
      const bytes = await readFile(join(storagePath, `${imageId}.png`));
      const currentIds = [];
      // Distinct real FK-linked users and current references precede the orphan in creation order.
      for (let index = 0; index < 101; index++) {
        const userId = id(), requestId = id(), resourceId = id(); currentIds.push(resourceId);
        await prisma.user.create({ data: { id: userId, account: `gc_${userId.slice(0, 20)}`, passwordHash: 'synthetic-gc-fixture' } });
        await prisma.profileRequest.create({ data: { id: requestId, userId, keyHash: id() + id(), keyId: 'v1',
          fingerprint: id() + id(), operation: 'avatar', state: 'succeeded', expiresAt: new Date(0) } });
        await prisma.avatarResource.create({ data: { id: resourceId, userId, requestId, volumeId: config.id,
          bytes: 2097152, checksum: (await prisma.avatarResource.findUniqueOrThrow({ where: { id: imageId } })).checksum,
          state: 'published', createdAt: new Date(0), retainUntil: new Date(0) } });
        await prisma.userProfile.create({ data: { userId, avatarId: resourceId } });
        await writeFile(join(storagePath, `${resourceId}.png`), bytes);
      }
      const requestId = id(), orphanId = id();
      await prisma.profileRequest.create({ data: { id: requestId, userId: person.userId, keyHash: id() + id(), keyId: 'v1',
        fingerprint: id() + id(), operation: 'avatar', state: 'pending', expiresAt: new Date(0) } });
      await prisma.avatarResource.create({ data: { id: orphanId, userId: person.userId, requestId, volumeId: config.id,
        bytes: 2097152, state: 'reserved', createdAt: new Date(1), retainUntil: new Date(0) } });
      await writeFile(join(storagePath, `${orphanId}.pending`), bytes);
      const reserved = BigInt(103 * 2097152);
      await prisma.avatarVolume.update({ where: { id: config.id }, data: { reserved } });
      process.env.AVATAR_STORAGE_CAPACITY_BYTES = String(reserved);
      const oldCandidates = await prisma.avatarResource.findMany({ where: { volumeId: config.id,
        retainUntil: { lt: new Date() }, state: { not: 'deleted' } }, take: 100, orderBy: { createdAt: 'asc' } });
      assert.equal(oldCandidates.length, 100);
      assert.ok(oldCandidates.every((resource) => currentIds.includes(resource.id)));
      assert.ok(!oldCandidates.some((resource) => resource.id === orphanId));
      assert.equal((await upload(person.token, png, 7)).status, 503);
      assert.equal(await users.collect(await storage.config()), 1);
      assert.equal((await prisma.avatarVolume.findUniqueOrThrow({ where: { id: config.id } })).reserved, reserved - 2097152n);
      assert.equal((await prisma.avatarResource.findUniqueOrThrow({ where: { id: orphanId } })).state, 'deleted');
      await assert.rejects(readFile(join(storagePath, `${orphanId}.pending`)), { code: 'ENOENT' });
      for (const resourceId of currentIds) assert.deepEqual(await readFile(join(storagePath, `${resourceId}.png`)), bytes);
      assert.equal((await avatar(person.token, currentUrl)).status, 200);
      assert.equal(await users.collect(await storage.config()), 0);
      assert.equal((await upload(person.token, png, 7)).status, 200);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    for (const path of [storagePath, backup]) {
      // Each path is a fixed random sibling of the worktree owned by this invocation.
      await removeOwned(path);
    }
  }
}
