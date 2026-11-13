import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, createHash, generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const key = () => randomBytes(16).toString('hex');
const form = (account = 'student_7', contact = 'student@example.com') => ({ account, contact, contactType: 'email', password: 'Z7!kP2' });

export async function registrationChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG, AuthKeys } = await code('auth/auth-config.js');
  const { AUTH_CLOCK } = await code('auth/auth-error.js');
  const { AUTH_DELIVERY } = await code('auth/delivery.js');
  const { PASSWORD_ENGINE, scryptEngine } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { AuthStore, AuthDatabaseFailure } = await code('auth/auth-store.js');
  const database = await instance.createDatabase();
  assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) } })).code, 0);
  const previous = new Map(['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'].map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  const publicKey = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0]?.Value;
  assert.equal(typeof publicKey, 'string');
  process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey;
  const secrets = new Map([['v1', randomBytes(32)]]);
  const config = { mode: 'test', activeKeyId: 'v1', keys: secrets };
  const logs = [];
  const logger = Object.fromEntries(['log', 'error', 'warn', 'debug', 'verbose', 'fatal'].map((name) =>
    [name, (...items) => logs.push(items.map(String).join(' '))]));
  let app, prisma, inbox, store;
  let now = Date.now();

  async function open({ engine, delivery, authConfig = config, clock = () => new Date(now) } = {}) {
    const builder = Test.createTestingModule({ imports: [AppModule] }).setLogger(logger)
      .overrideProvider(AUTH_CONFIG).useValue(authConfig).overrideProvider(AUTH_CLOCK).useValue(clock);
    if (engine) builder.overrideProvider(PASSWORD_ENGINE).useValue(engine);
    if (delivery) builder.overrideProvider(AUTH_DELIVERY).useValue(delivery);
    const module = await builder.compile();
    app = module.createNestApplication();
    app.useLogger(logger); configureApp(app); await app.init();
    prisma = app.get(PrismaService); inbox = app.get(AUTH_DELIVERY); store = app.get(AuthStore);
  }
  async function reset(options) {
    await app?.close(); app = undefined; now = Date.now(); logs.length = 0;
    for (const table of ['auth_requests', 'auth_challenges', 'categories', 'users', 'auth_rate_events', 'auth_rate_buckets', 'auth_key_versions']) {
      await instance.query(database, `DELETE FROM ${table}`);
    }
    await open(options);
  }
  const post = (route, body, id = key()) => request(app.getHttpServer()).post(`/auth/${route}`).set('Idempotency-Key', id).send(body);
  async function prepare(body = form(), id = key()) {
    const response = await post('registration-challenges', body, id);
    assert.equal(response.status, 202, '发码未成功');
    const message = inbox.take(response.body.data.challengeId);
    assert.ok(message, '同进程测试通道未收到消息');
    return { ...body, account: body.account.trim().toLowerCase(), challengeId: message.challengeId, code: message.code };
  }
  const run = (name, work, options) => check(name, async () => { await reset(options); await work(); });
  try {
    await run('密钥保留覆盖实际回执期限，时钟回拨不缩短已有保护', async () => {
      let tick = now;
      await app.close(); await open({ clock: () => new Date(tick++) });
      assert.equal((await post('registration-challenges', form())).status, 202);
      const receipt = await prisma.authRequest.findFirstOrThrow();
      const version = await prisma.authKeyVersion.findUniqueOrThrow({ where: { id: receipt.keyId } });
      assert.ok(version.retainUntil.getTime() >= receipt.expiresAt.getTime(), '密钥先于回执到期');
      tick -= 10000;
      assert.equal((await post('registration-challenges', form('another_user', 'other@example.com'))).status, 202);
      const retained = await prisma.authKeyVersion.findUniqueOrThrow({ where: { id: receipt.keyId } });
      assert.ok(retained.retainUntil.getTime() >= version.retainUntil.getTime(), '入口请求缩短了已有密钥保留期');
    });
    await run('真实 HTTP 邮箱注册、规范化、强哈希和最小响应', async () => {
      const input = await prepare(form(' Student_7 ', 'Student+tag@EXAMPLE.COM'));
      const response = await post('register', input);
      assert.equal(response.status, 201);
      assert.deepEqual(response.body, { data: { registered: true } });
      assert.equal(response.headers['cache-control'], 'no-store');
      const user = await prisma.user.findFirstOrThrow({ include: { contacts: true } });
      assert.equal(user.account, 'student_7'); assert.equal(user.role, 'user'); assert.equal(user.enabled, true);
      assert.equal(await prisma.category.count({ where: { userId: user.id, isPreset: true } }), 10);
      assert.equal(user.contacts[0].contact, 'student+tag@example.com');
      assert.ok(user.passwordHash.startsWith('scrypt$1$131072$8$1$'));
      const challenge = await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } });
      assert.equal(challenge.state, 'consumed'); assert.equal(challenge.userId, user.id);
      assert.match(challenge.secretDigest, /^[a-f0-9]{64}$/);
      const persisted = JSON.stringify(await prisma.authRequest.findMany());
      for (const secret of [input.password, `"${input.code}"`]) assert.ok(!persisted.includes(secret));
      assert.equal(await prisma.authSession.count(), 0);
      const session = { id: key(), userId: user.id, tokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
        securityVersion: user.securityVersion, expiresAt: new Date(now + 604800000), lastUsedAt: new Date(now) };
      await prisma.authSession.create({ data: session });
      await prisma.authChallenge.create({ data: { id: key(), purpose: 'password_reset', account: user.account,
        contactType: 'email', contact: user.contacts[0].contact, keyId: 'v1', userId: user.id,
        secretDigest: app.get(AuthKeys).digest('v1', 'challenge', ['password_reset', randomBytes(32).toString('base64url')]),
        state: 'active', createdAt: new Date(now), expiresAt: new Date(now + 900000), activationDeadline: new Date(now + 10000) } });
      await assert.rejects(prisma.authSession.create({ data: { ...session, id: key(), userId: '0'.repeat(32), tokenHash: key().repeat(2) } }),
        (error) => error.code === 'P2003');
      await assert.rejects(prisma.authSession.create({ data: { ...session, id: key() } }), (error) => error.code === 'P2002');
      await assert.rejects(prisma.$executeRawUnsafe('CREATE TABLE forbidden_auth_runtime(id INT)'), (error) => error.code === 'P2010');
      const snapshot = async () => {
        const result = {};
        for (const row of await instance.query(database, 'SHOW TABLES')) {
          const table = Object.values(row)[0]; assert.match(table, /^[a-z_]+$/);
          const primary = await instance.query(database,
            "SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION",
            [database, table]);
          assert.ok(primary.length > 0, '快照表必须有稳定主键');
          for (const column of primary) assert.match(column.name, /^[a-z_]+$/);
          const order = primary.map((column) => `\`${column.name}\``).join(', ');
          result[table] = await instance.query(database, `SELECT * FROM \`${table}\` ORDER BY ${order}`);
        }
        return JSON.stringify(result, (_name, value) => typeof value === 'bigint' ? value.toString() : value);
      };
      const before = await snapshot();
      assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) } })).code, 0);
      assert.equal(await snapshot(), before, '带用户/会话/挑战/回执数据的重复迁移产生副作用');
    });
    await run('真实手机号注册与客户端越权字段拒绝', async () => {
      const body = { ...form('phone_user', '13800138000'), contactType: 'phone' };
      const bad = await post('registration-challenges', { ...body, role: 'admin', userId: key() });
      assert.equal(bad.status, 400); assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
      const input = await prepare(body);
      assert.equal((await post('register', input)).status, 201);
      assert.equal((await prisma.userContact.findFirstOrThrow()).contact, '+8613800138000');
      assert.equal((await request(app.getHttpServer()).get('/auth/test/code')).status, 404);
    });
    await run('发码和注册成功响应丢失可重放且不重复投递或创建', async () => {
      const sendKey = key(), registerKey = key(), body = form();
      const input = await prepare(body, sendKey);
      const replay = await post('registration-challenges', body, sendKey);
      assert.equal(replay.status, 202); assert.equal(replay.body.data.challengeId, input.challengeId);
      assert.equal(inbox.take(input.challengeId), undefined);
      assert.equal((await post('register', input, registerKey)).status, 201);
      now += 300001;
      assert.equal((await post('register', input, registerKey)).status, 201);
      assert.equal(await prisma.user.count(), 1);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'send' } }), 1);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'verify' } }), 1);
      assert.equal((await post('register', input)).status, 400);
      assert.equal((await post('registration-challenges', { ...body, password: 'New9!pwd' }, sendKey)).status, 409);
    });
    await run('同一挑战和不同请求并发仅创建一次用户', async () => {
      const input = await prepare();
      const responses = await Promise.all(Array.from({ length: 4 }, () => post('register', input)));
      assert.equal(responses.filter((result) => result.status === 201).length, 1);
      assert.equal(await prisma.user.count(), 1);
      assert.equal(await prisma.userContact.count(), 1);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).state, 'consumed');
    });
    await run('错误计数实际提交、错误响应重放不重复扣减、第五次锁定', async () => {
      const input = await prepare(), wrong = { ...input, code: input.code === '000000' ? '000001' : '000000' };
      const firstKey = key();
      assert.equal((await post('register', wrong, firstKey)).status, 400);
      assert.equal((await post('register', wrong, firstKey)).status, 400);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).failedAttempts, 1);
      for (let i = 0; i < 4; i++) assert.equal((await post('register', wrong)).status, 400);
      const locked = await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } });
      assert.equal(locked.failedAttempts, 5); assert.equal(locked.state, 'locked');
      assert.equal((await post('register', input)).status, 400);
      assert.equal(await prisma.user.count(), 0);
    });
    await run('验证码有效期边界和跨账号、跨目标、跨用途均拒绝', async () => {
      const input = await prepare();
      for (const changes of [{ account: 'another_user' }, { contact: 'other@example.com' }]) {
        assert.equal((await post('register', { ...input, ...changes })).status, 400);
      }
      await prisma.authChallenge.update({ where: { id: input.challengeId }, data: { purpose: 'password_reset' } });
      assert.equal((await post('register', input)).status, 400);
      await prisma.authChallenge.update({ where: { id: input.challengeId }, data: { purpose: 'registration' } });
      now += 300000;
      assert.equal((await post('register', input)).status, 400);
      assert.equal(await prisma.user.count(), 0);
    });
    await run('唯一约束冲突不区分账号和联系方式且不消费挑战', async () => {
      assert.equal((await post('register', await prepare())).status, 201);
      now += 60000;
      const inputs = [await prepare(form('another_user')), await prepare(form('student_7', 'other@example.com'))];
      for (const input of inputs) {
        const response = await post('register', input);
        assert.equal(response.status, 409); assert.equal(response.body.error.code, 'REGISTRATION_UNAVAILABLE');
        assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).state, 'active');
        assert.ok(!JSON.stringify(response.body).includes(input.contact));
      }
      assert.equal(await prisma.user.count(), 1); assert.equal(await prisma.userContact.count(), 1);
    });
    await run('不同目标并发注册相同规范账号由数据库唯一性兜底', async () => {
      const inputs = [];
      for (let i = 0; i < 3; i++) inputs.push(await prepare(form('same_user', `target${i}@example.com`)));
      const responses = await Promise.all(inputs.map((input) => post('register', input)));
      assert.equal(responses.filter((response) => response.status === 201).length, 1);
      assert.equal(responses.filter((response) => response.status === 409).length, 2);
      assert.equal(await prisma.user.count(), 1); assert.equal(await prisma.userContact.count(), 1);
    });
    await run('发送间隔重启后仍有效，失败新投递不使旧挑战失效', async () => {
      const input = await prepare();
      await app.close(); await open();
      const limited = await post('registration-challenges', form());
      assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '60');
      now += 60000;
      inbox.deliver = async () => { throw new Error('synthetic-delivery-failure'); };
      assert.equal((await post('registration-challenges', form())).status, 503);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).state, 'active');
      assert.equal((await post('register', input)).status, 201);
    });
    await run('目标发送滚动一小时最多五次，边界到期才释放额度', async () => {
      const started = now;
      for (let i = 0; i < 5; i++) {
        const response = await post('registration-challenges', form());
        assert.equal(response.status, 202); inbox.take(response.body.data.challengeId); now += 60000;
      }
      assert.equal((await post('registration-challenges', form())).status, 429);
      now = started + 3599999;
      assert.equal((await post('registration-challenges', form())).status, 429);
      now = started + 3600000;
      assert.equal((await post('registration-challenges', form())).status, 202);
      assert.equal(await prisma.authChallenge.count({ where: { state: 'active' } }), 1);
    });
    await run('跨挑战的目标校验预算十次，重启和重发不能清零', async () => {
      const input = await prepare();
      for (let i = 0; i < 10; i++) assert.equal((await post('register', { ...input, challengeId: key() })).status, 400);
      await app.close(); await open();
      const limited = await post('register', input);
      assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '900');
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).failedAttempts, 0);
      now += 900000;
      assert.equal((await post('register', input)).status, 400);
    });
    await run('无效 DTO 也计入来源预算，伪造代理头和重启不能绕过', async () => {
      for (let i = 0; i < 60; i++) assert.equal((await post('registration-challenges', { ...form(), password: 'short' })).status, 400);
      await app.close(); await open();
      const limited = await post('registration-challenges', form()).set('X-Forwarded-For', '203.0.113.99');
      assert.equal(limited.status, 429); assert.equal(limited.body.error.code, 'RATE_LIMITED');
      assert.ok(Number(limited.headers['retry-after']) > 0);
      assert.equal(await prisma.authChallenge.count(), 0);
    });
    await run('畸形 JSON 在解析前计入来源预算且错误不回显原文', async () => {
      for (let i = 0; i < 60; i++) {
        const response = await request(app.getHttpServer()).post('/auth/register').set('Content-Type', 'application/json')
          .send('{"password":"private-json-marker",');
        assert.equal(response.status, 400); assert.equal(response.headers['cache-control'], 'no-store');
        assert.ok(!JSON.stringify(response.body).includes('private-json-marker'));
      }
      assert.equal((await post('registration-challenges', form())).status, 429);
      assert.equal(await prisma.authChallenge.count(), 0);
    });
    await run('密钥轮换保留旧挑战、回执和限流；漏配旧钥失败关闭', async () => {
      const sendKey = key(), input = await prepare(form(), sendKey);
      const rotated = { mode: 'test', activeKeyId: 'v2', keys: new Map([...secrets, ['v2', randomBytes(32)]]) };
      await app.close(); await open({ authConfig: rotated });
      assert.equal(app.get(AuthKeys).config.activeKeyId, 'v2');
      assert.equal((await post('registration-challenges', form())).status, 429);
      assert.equal((await post('registration-challenges', form(), sendKey)).body.data.challengeId, input.challengeId);
      assert.equal((await post('register', input)).status, 201);
      await app.close(); await open({ authConfig: { ...rotated, keys: new Map([['v2', rotated.keys.get('v2')]]) } });
      assert.equal((await post('registration-challenges', form('other_user', 'other@example.com'))).status, 503);
    });
    await run('紧急撤钥按持久化期限恢复，新注册可用且旧请求和秘密不复活', async () => {
      const sendKey = key(), registerKey = key();
      const registered = await prepare(form(), sendKey);
      assert.equal((await post('register', registered, registerKey)).status, 201);
      const pending = await prepare(form('pending_user', 'pending@example.com'));
      const snapshot = async () => JSON.stringify({
        users: await prisma.user.findMany({ orderBy: { id: 'asc' } }),
        challenges: await prisma.authChallenge.findMany({ orderBy: { id: 'asc' } }),
        requests: await prisma.authRequest.findMany({ orderBy: { id: 'asc' } }),
        buckets: await prisma.authRateBucket.findMany({ orderBy: { id: 'asc' } }),
        events: await prisma.authRateEvent.findMany({ orderBy: { id: 'asc' } }),
        versions: await prisma.authKeyVersion.findMany({ orderBy: { id: 'asc' } }),
      });
      // 对应恢复手册：停止旧实例后读取数据库登记期限，不缩短期限或删除预算换取可用。
      // 原生驱动默认按宿主机时区解释 DATETIME；显式返回 UTC 字符串，避免本地 +08 改变边界。
      const deadline = (await instance.query(database,
        "SELECT DATE_FORMAT(MAX(retain_until), '%Y-%m-%dT%H:%i:%s.%fZ') AS resume_after_utc FROM auth_key_versions"))[0].resume_after_utc;
      const recovery = new Date(deadline);
      assert.ok(Number.isFinite(recovery.getTime()));
      const before = await snapshot();
      const replacement = { mode: 'test', activeKeyId: 'v2', keys: new Map([['v2', randomBytes(32)]]) };
      await app.close(); await open({ authConfig: replacement });
      const fresh = form('recovered_user', 'recovered@example.com');
      for (const tick of [now + 300001, recovery.getTime() - 1]) {
        now = tick;
        assert.equal((await post('registration-challenges', fresh)).status, 503);
        assert.equal((await post('register', pending)).status, 503);
        assert.ok(await snapshot() === before, '提前恢复改变了既有用户、授权或预算');
      }
      now = recovery.getTime();
      await app.close(); await open({ authConfig: replacement });
      const response = await post('registration-challenges', fresh);
      assert.equal(response.status, 202);
      const message = inbox.take(response.body.data.challengeId);
      assert.ok(message);
      assert.equal((await post('register', { ...fresh, challengeId: message.challengeId, code: message.code })).status, 201);
      assert.equal((await post('registration-challenges', form(), sendKey)).status, 400);
      assert.equal((await post('register', registered, registerKey)).status, 400);
      assert.equal((await post('register', pending)).status, 400);
      assert.equal((await post('register', registered)).status, 400);
      assert.equal(await prisma.user.count(), 2);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: registered.challengeId } })).state, 'consumed');
      assert.ok((await prisma.authChallenge.findUniqueOrThrow({ where: { id: pending.challengeId } })).expiresAt.getTime() <= now);
      assert.equal(await prisma.authRateEvent.count({ where: { bucket: { keyId: 'v1' }, kind: 'request' } }), 3);
      assert.equal(await prisma.authRateEvent.count({ where: { bucket: { keyId: 'v1' }, kind: 'send' } }), 2);
      assert.equal(await prisma.authRateEvent.count({ where: { bucket: { keyId: 'v1' }, kind: 'verify' } }), 1);
      assert.ok((await prisma.authRequest.findMany({ where: { keyId: 'v1' } })).every((row) => row.expiresAt.getTime() <= now));
      assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
      assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
    });
    await run('同名密钥被替换不能静默重置验证和限流', async () => {
      const input = await prepare();
      await app.close(); await open({ authConfig: { ...config, keys: new Map([['v1', randomBytes(32)]]) } });
      assert.equal((await post('register', input)).status, 503);
      assert.equal(await prisma.user.count(), 0);
    });
    await run('事务在用户创建后失败仍整体回滚，同请求接管不重复扣预算', async () => {
      const input = await prepare(), registerKey = key();
      const original = store.transaction.bind(store);
      store.transaction = (work) => original((tx) => work(new Proxy(tx, { get(target, name) {
        if (name !== 'authRequest') return Reflect.get(target, name);
        return new Proxy(target.authRequest, { get(delegate, member) {
          if (member !== 'updateMany') return Reflect.get(delegate, member);
          return (args) => {
            if (args.data.statusCode === 201) throw new Error('synthetic-after-user-create');
            return delegate.updateMany(args);
          };
        } });
      } })));
      assert.equal((await post('register', input, registerKey)).status, 503);
      assert.equal(await prisma.user.count(), 0); assert.equal(await prisma.userContact.count(), 0);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).state, 'active');
      store.transaction = original; now += 31000;
      assert.equal((await post('register', input, registerKey)).status, 201);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'verify' } }), 1);
    });
    await run('已提交但响应未知可按原请求确认，回执过期不能再消费', async () => {
      const input = await prepare(), registerKey = key();
      const original = store.transaction.bind(store);
      store.transaction = async (work) => {
        const result = await original(work);
        if (result?.status === 201) throw new AuthDatabaseFailure(false);
        return result;
      };
      assert.equal((await post('register', input, registerKey)).status, 503);
      assert.equal(await prisma.user.count(), 1);
      store.transaction = original;
      assert.equal((await post('register', input, registerKey)).status, 201);
      now += 86400001;
      assert.equal((await post('register', input, registerKey)).status, 400);
      assert.equal(await prisma.user.count(), 1);
    });
    await run('密码派生期间挑战过期，最终事务拒绝且不消费', async () => {
      let release, entered;
      const started = new Promise((resolve) => { entered = resolve; });
      const blocked = new Promise((resolve) => { release = resolve; });
      const engine = async (password, salt) => { entered(); await blocked; return scryptEngine(password, salt); };
      await app.close(); await open({ engine });
      const input = await prepare();
      const response = post('register', input).then((result) => result);
      await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('派生未进入')), 2000))]);
      now += 300000; release();
      assert.equal((await response).status, 400);
      assert.equal(await prisma.user.count(), 0);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).state, 'active');
    });
    await run('待投递秘密不可消费，迟到激活不复活超时挑战', async () => {
      let release, entered, captured;
      const started = new Promise((resolve) => { entered = resolve; });
      const blocked = new Promise((resolve) => { release = resolve; });
      await app.close(); await open({ delivery: { async deliver(message) { captured = message; entered(); await blocked; } } });
      const sending = post('registration-challenges', form()).then((result) => result);
      await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('投递未进入')), 2000))]);
      assert.equal((await post('register', { ...form(), challengeId: captured.challengeId, code: captured.code })).status, 400);
      now += 10001; release();
      assert.equal((await sending).status, 503);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: captured.challengeId } })).state, 'failed');
      assert.equal(await prisma.user.count(), 0);
    });
    await run('禁用投递拒绝注册但不阻断存活和就绪', async () => {
      await app.close(); await open({ authConfig: { ...config, mode: 'disabled' } });
      const response = await post('registration-challenges', form());
      assert.equal(response.status, 503); assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
      assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
    });
    await run('未预热账号遇到错误固定公钥时拒绝，修正后恢复且不自动拉钥', async () => {
      const oldUrl = process.env.DATABASE_URL;
      await app.close();
      process.env.DATABASE_URL = await instance.runtimeUrl(database);
      process.env.DB_AUTH_RSA_PUBLIC_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
      try {
        await open();
        assert.equal((await post('registration-challenges', form())).status, 503);
        assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
        assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 503);
        await app.close(); process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey;
        await open();
        assert.equal((await post('registration-challenges', form())).status, 202);
        assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
      } finally { process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey; process.env.DATABASE_URL = oldUrl; }
    });
    await run('真实限流表权限故障有界拒绝，无内存后备且探针保持独立', async () => {
      const runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, `REVOKE SELECT ON \`${database}\`.\`auth_rate_events\` FROM ?@'%'`, [runtimeUser]);
      try {
        const start = Date.now(), response = await post('registration-challenges', form());
        assert.equal(response.status, 503); assert.ok(Date.now() - start < 5000);
        assert.equal(await prisma.user.count(), 0);
        assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
        assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
      } finally { await instance.query(database, `GRANT SELECT ON \`${database}\`.\`auth_rate_events\` TO ?@'%'`, [runtimeUser]); }
    });
  } catch (error) {
    for (const entry of logs.filter((line) => line.startsWith('认证事务未确认')).slice(-3)) console.error(entry);
    if (prisma) {
      try { await prisma.$queryRaw`SELECT 1`; console.error('DB_DIAGNOSTIC plain-query=PASS'); }
      catch (probe) {
        const diagnostic = String(probe.message) + JSON.stringify(probe.meta ?? {});
        console.error(`DB_DIAGNOSTIC rsa=${/RSA|public.key/i.test(diagnostic)} access=${/denied/i.test(diagnostic)} timeout=${/timeout|timed.out/i.test(diagnostic)}`);
      }
    }
    throw error;
  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
