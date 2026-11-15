import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { spawnSync } from 'node:child_process';
import { migrate } from '../../scripts/db/command.mjs';
import { E2E_ACCOUNT, assertTarget, initializeAccount } from '../../scripts/dev-account.mjs';

const key = () => randomBytes(16).toString('hex');
const accountPassword = 'E2e!Pass2026';

export async function directRegistrationChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { AUTH_CLOCK } = await code('auth/auth-error.js');
  const { AUTH_DELIVERY } = await code('auth/delivery.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { AuthStore } = await code('auth/auth-store.js');
  const { authId } = await code('auth/auth-rate-limiter.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const database = await instance.createDatabase();
  assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) } })).code, 0);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'AUTH_RESET_LINK_READY', 'AUTH_RESET_LINK_URL'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3002'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  const publicKey = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0]?.Value;
  assert.equal(typeof publicKey, 'string');
  process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey;
  process.env.AUTH_RESET_LINK_READY = 'true';
  process.env.AUTH_RESET_LINK_URL = 'https://reset.example.test/account/reset';
  const secrets = new Map([['v1', randomBytes(32)]]);
  const on = { mode: 'disabled', directRegistration: true, activeKeyId: 'v1', keys: secrets };
  const off = { mode: 'test', activeKeyId: 'v1', keys: secrets };
  const empty = { mode: 'disabled', activeKeyId: '', keys: new Map() };
  const logs = [];
  const logger = Object.fromEntries(['log', 'error', 'warn', 'debug', 'verbose', 'fatal'].map((name) =>
    [name, (...items) => logs.push(items.map(String).join(' '))]));
  let app, prisma, hasher, store;
  let now = Date.now();

  async function open({ authConfig = on, clock = () => new Date(now) } = {}) {
    const module = await Test.createTestingModule({ imports: [AppModule] }).setLogger(logger)
      .overrideProvider(AUTH_CONFIG).useValue(authConfig).overrideProvider(AUTH_CLOCK).useValue(clock).compile();
    app = module.createNestApplication();
    app.useLogger(logger); configureApp(app); await app.init();
    prisma = app.get(PrismaService); hasher = app.get(PasswordHasher); store = app.get(AuthStore);
  }
  async function reset(options) {
    await app?.close(); app = undefined; now = Date.now(); logs.length = 0;
    for (const table of ['auth_sessions', 'auth_requests', 'auth_challenges', 'user_contacts', 'categories', 'users',
      'auth_rate_events', 'auth_rate_buckets', 'auth_key_versions']) {
      await instance.query(database, `DELETE FROM ${table}`);
    }
    await open(options);
  }
  const post = (route, body, id = key()) =>
    request(app.getHttpServer()).post(`/auth/${route}`).set('Idempotency-Key', id).send(body);
  const login = (account, value) =>
    request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account, password: value });
  const profile = (token, method = 'get', data) => {
    const call = method === 'get' ? request(app.getHttpServer()).get('/users/me')
      : request(app.getHttpServer()).patch('/users/me').set('Idempotency-Key', key()).send(data);
    return call.set('Authorization', `Bearer ${token}`);
  };
  const run = (name, work, options) => check(name, async () => { await reset(options); await work(); });
  try {
    await run('真实 HTTP 免验证注册只创建普通用户，无联系方式、挑战或会话', async () => {
      const response = await post('dev-registration', { account: ' Student_7 ', password: accountPassword });
      assert.equal(response.status, 201);
      assert.deepEqual(response.body, { data: { registered: true } });
      assert.equal(response.headers['cache-control'], 'no-store');
      const user = await prisma.user.findFirstOrThrow({ include: { contacts: true } });
      assert.equal(user.account, 'student_7');
      assert.equal(user.role, 'user'); assert.equal(user.enabled, true);
      assert.equal(await prisma.category.count({ where: { userId: user.id, isPreset: true } }), 10);
      assert.match(user.id, /^[a-f0-9]{32}$/);
      assert.ok(user.passwordHash.startsWith('scrypt$1$131072$8$1$'));
      assert.equal(user.contacts.length, 0);
      assert.equal(await prisma.userContact.count(), 0);
      assert.equal(await prisma.authChallenge.count(), 0);
      assert.equal(await prisma.authSession.count(), 0);
      const persisted = JSON.stringify(await prisma.authRequest.findMany());
      for (const secret of [accountPassword, 'verifiedAt', 'contact']) assert.ok(!persisted.includes(secret));
    });
    await run('伪造字段、请求头、查询参数、原型键与畸形请求一律拒绝', async () => {
      const form = { account: 'student_7', password: accountPassword };
      for (const extra of [
        { challengeId: 'c'.repeat(32) }, { code: '001234' }, { contactType: 'email' },
        { contact: 'a@example.com' }, { role: 'admin' }, { userId: key() },
        { enabled: true }, { verifiedAt: new Date().toISOString() },
        { directRegistration: true }, { skipVerification: true },
      ]) {
        const response = await post('dev-registration', { ...form, ...extra });
        assert.equal(response.status, 400, `未拒绝字段：${Object.keys(extra)[0]}`);
        assert.equal(response.body.error.code, 'VALIDATION_ERROR');
      }
      const forged = await request(app.getHttpServer())
        .post('/auth/dev-registration?directRegistration=enabled')
        .set('Idempotency-Key', key()).set('X-AUTH-DIRECT-REGISTRATION', 'enabled')
        .set('Content-Type', 'application/json')
        .send('{"account":"student_7","password":"E2e!Pass2026","__proto__":{"role":"admin"}}');
      assert.equal(forged.status, 400);
      assert.equal(forged.body.error.code, 'VALIDATION_ERROR');
      const missing = await request(app.getHttpServer()).post('/auth/dev-registration').send(form);
      assert.equal(missing.status, 400);
      assert.equal(missing.body.error.code, 'VALIDATION_ERROR');
      const malformed = await request(app.getHttpServer()).post('/auth/dev-registration')
        .set('Content-Type', 'application/json').set('Idempotency-Key', key())
        .send('{"password":"private-json-marker",');
      assert.equal(malformed.status, 400);
      assert.ok(!JSON.stringify(malformed.body).includes('private-json-marker'));
      assert.equal(await prisma.user.count(), 0);
    });
    await run('关闭开关后端点 404，原验证码注册流程原样恢复', async () => {
      const denied = await post('dev-registration', { account: 'student_7', password: accountPassword });
      assert.equal(denied.status, 404);
      assert.equal(denied.body.error.code, 'NOT_FOUND');
      assert.equal(await prisma.user.count(), 0);
      const inbox = app.get(AUTH_DELIVERY);
      const form = { account: 'student_8', password: accountPassword, contactType: 'email', contact: 's8@example.com' };
      const issued = await post('registration-challenges', form);
      assert.equal(issued.status, 202);
      const message = inbox.take(issued.body.data.challengeId);
      assert.ok(message);
      const registered = await post('register', { ...form, challengeId: message.challengeId, code: message.code });
      assert.equal(registered.status, 201);
      assert.equal(await prisma.userContact.count(), 1);
    }, { authConfig: off });
    await run('空密钥环默认配置下未启用端点直接 404，不触碰限流存储', async () => {
      await app.close(); await open({ authConfig: empty });
      const denied = await post('dev-registration', { account: 'student_7', password: accountPassword });
      assert.equal(denied.status, 404);
      assert.equal(await prisma.authRateEvent.count(), 0);
      assert.equal(await prisma.authKeyVersion.count(), 0);
      assert.equal(await prisma.authRequest.count(), 0);
    });
    await run('幂等重放不重复建号，同键不同内容 409，不同键并发只成功一次', async () => {
      const body = { account: 'student_7', password: accountPassword }, id = key();
      assert.equal((await post('dev-registration', body, id)).status, 201);
      assert.equal((await post('dev-registration', body, id)).status, 201);
      assert.equal(await prisma.user.count(), 1);
      const conflict = await post('dev-registration', { ...body, password: 'Another!Pass9' }, id);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      const concurrent = await Promise.all(Array.from({ length: 4 }, () =>
        post('dev-registration', { account: 'other_user', password: accountPassword })));
      assert.equal(concurrent.filter((result) => result.status === 201).length, 1);
      assert.ok(concurrent.every((result) => result.status === 201 || result.status === 409));
      for (const result of concurrent.filter((item) => item.status === 409)) {
        assert.equal(result.body.error.code, 'REGISTRATION_UNAVAILABLE');
      }
      assert.equal(await prisma.user.count(), 2);
    });
    await run('同一幂等键并发只创建一次用户，其余有界拒绝或回放', async () => {
      const form = { account: 'concurrent_user', password: accountPassword }, id = key();
      const responses = await Promise.all(Array.from({ length: 4 }, () => post('dev-registration', form, id)));
      assert.ok(responses.some((result) => result.status === 201));
      assert.ok(responses.every((result) => result.status === 201 || result.status === 409));
      assert.equal(await prisma.user.count(), 1);
    });
    await run('重复账号、非法账号与弱密码各有明确结果', async () => {
      assert.equal((await post('dev-registration', { account: 'student_7', password: accountPassword })).status, 201);
      const conflict = await post('dev-registration', { account: 'student_7', password: 'Another!Pass9' });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'REGISTRATION_UNAVAILABLE');
      for (const body of [
        { account: 'abc', password: accountPassword },
        { account: 'student_9', password: '123456' },
        { account: 'student_9', password: 'student_9' },
        { account: 'student_9' },
      ]) {
        const response = await post('dev-registration', body);
        assert.equal(response.status, 400);
        assert.equal(response.body.error.code, 'VALIDATION_ERROR');
      }
      assert.equal(await prisma.user.count(), 1);
    });
    await run('账号限流在超出预算后有界拒绝，重启不清零', async () => {
      const form = { account: 'limited_user', password: accountPassword };
      assert.equal((await post('dev-registration', form)).status, 201);
      // 账号已存在后继续提交只得到统一冲突，但每次原请求仍消耗同一账号的校验预算。
      for (let i = 0; i < 9; i++) assert.equal((await post('dev-registration', form)).status, 409);
      const limited = await post('dev-registration', form);
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers['retry-after']) > 0);
      await app.close(); await open();
      assert.equal((await post('dev-registration', { account: 'fresh_user', password: accountPassword })).status, 201);
      assert.equal((await post('dev-registration', form)).status, 429);
    });
    await run('用户创建后回执写入失败，最终事务整体回滚且可按原请求确认', async () => {
      const form = { account: 'rollback_user', password: accountPassword }, id = key();
      const baseline = logs.length;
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
      const failed = await post('dev-registration', form, id);
      assert.equal(failed.status, 503);
      assert.ok(logs.length > baseline, '503 未产生新增异常日志');
      const emitted = logs.slice(baseline).join('\n');
      assert.ok(/503|认证事务未确认/.test(emitted), `异常日志缺少可鉴别标记：${emitted.slice(0, 200)}`);
      assert.ok(!emitted.includes(accountPassword));
      assert.ok(!emitted.includes('mysql://'));
      assert.equal(await prisma.user.count(), 0);
      assert.equal(await prisma.authRequest.count({ where: { state: 'succeeded' } }), 0);
      store.transaction = original;
      now += 31000;
      assert.equal((await post('dev-registration', form, id)).status, 201);
      assert.equal(await prisma.user.count(), 1);
    });
    await run('免验证账号无已验证联系方式，找回请求不产生重置授权', async () => {
      assert.equal((await post('dev-registration', { account: 'reset_probe', password: accountPassword })).status, 201);
      assert.equal(await prisma.userContact.count(), 0);
      await app.close(); await open({ authConfig: off });
      const response = await post('password-reset-requests', {
        account: 'reset_probe', contactType: 'email', contact: 'reset_probe@example.com',
      });
      assert.equal(response.status, 202);
      // 以后台请求回执落终态作为同步点，不用固定 sleep 造成假绿灯。
      const deadline = Date.now() + 5000;
      let settled = false;
      while (Date.now() < deadline) {
        const row = await prisma.authRequest.findFirst({ where: { operation: 'issue_reset' } });
        if (row && row.state !== 'pending') { settled = true; break; }
        await new Promise((done) => setTimeout(done, 50));
      }
      assert.ok(settled, '找回后台未在预算内确认请求');
      assert.equal(await prisma.authChallenge.count({ where: { purpose: 'password_reset' } }), 0);
      assert.equal(app.get(AUTH_DELIVERY).messages.size, 0);
      assert.equal(await prisma.authSession.count(), 0);
    });
    await run('关闭开关后已建账号仍可登录，伪造头与参数无法重新打开端点', async () => {
      const form = { account: 'persisted_user', password: accountPassword };
      assert.equal((await post('dev-registration', form)).status, 201);
      await app.close(); await open({ authConfig: off });
      const denied = await request(app.getHttpServer())
        .post('/auth/dev-registration?directRegistration=enabled')
        .set('Idempotency-Key', key()).set('X-AUTH-DIRECT-REGISTRATION', 'enabled')
        .send({ ...form, directRegistration: true, skipVerification: true });
      assert.equal(denied.status, 404);
      assert.equal((await login('persisted_user', accountPassword)).status, 200);
      assert.equal((await login('persisted_user', 'Wrong!Pass9')).status, 401);
      assert.equal(await prisma.user.count(), 1);
    });
    await check('production 显式开启免验证开关时服务启动失败且不回显凭据', async () => {
      // 直接读未脱敏的原始输出：若启动失败路径把连接串写进终端，断言必须失败。
      const result = spawnSync(process.execPath, ['dist/main.js'], {
        cwd: root,
        env: { ...process.env, NODE_ENV: 'production', AUTH_DIRECT_REGISTRATION: 'enabled',
          AUTH_DELIVERY_MODE: 'disabled', PORT: '3999',
          DATABASE_URL: 'mysql://leakuser:leakpass@127.0.0.1:3306/unused_local_db' },
        encoding: 'utf8', timeout: 15000,
      });
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      assert.notEqual(result.status, 0);
      assert.ok(output.includes('认证配置无效'), output.slice(0, 300));
      for (const leak of ['leakuser', 'leakpass', 'unused_local_db']) {
        assert.ok(!output.includes(leak), `启动失败输出泄露了 ${leak}`);
      }
    });
    await run('联调账号重复初始化不重置密码，生产目标拒绝，真实登录与资料流程可用', async () => {
      const deps = { prisma, hasher, makeId: authId, account: E2E_ACCOUNT, password: accountPassword };
      assert.equal((await initializeAccount(deps)).outcome, 'created');
      const original = await prisma.user.findUniqueOrThrow({ where: { account: E2E_ACCOUNT } });
      assert.ok(original.passwordHash.startsWith('scrypt$1$131072$8$1$'));
      assert.equal((await initializeAccount({ ...deps, password: 'Another!Pass9' })).outcome, 'exists');
      const after = await prisma.user.findUniqueOrThrow({ where: { account: E2E_ACCOUNT } });
      assert.equal(after.id, original.id);
      assert.equal(after.passwordHash, original.passwordHash);
      assert.equal(await prisma.user.count(), 1);
      assert.equal(await prisma.userContact.count(), 0);
      assert.throws(() => assertTarget({ nodeEnv: 'production',
        config: { NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/local_db',
          MIGRATION_DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/local_db',
          SHADOW_DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/shadow_db' }, confirm: 'local_db' }));
      assert.equal((await login(E2E_ACCOUNT, 'Wrong!Pass9')).status, 401);
      const session = await login(E2E_ACCOUNT, accountPassword);
      assert.equal(session.status, 200);
      const token = session.body.data.token;
      assert.equal(typeof token, 'string');
      const before = await profile(token);
      assert.equal(before.status, 200);
      assert.equal((await profile('not-a-token')).status, 401);
      const patched = await profile(token, 'patch', { version: before.body.data.version, school: '同济大学' });
      assert.equal(patched.status, 200);
      assert.equal((await profile(token)).body.data.school, '同济大学');
      const logout = await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${token}`);
      assert.equal(logout.status, 200);
      assert.equal((await profile(token)).status, 401);
      await app.close(); await open();
      assert.equal((await login(E2E_ACCOUNT, accountPassword)).status, 200);
      assert.equal((await profile(token)).status, 401);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
