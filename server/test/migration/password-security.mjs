import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL, URLSearchParams } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export async function passwordSecurityChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG, AuthKeys } = await code('auth/auth-config.js');
  const { AUTH_CLOCK, AuthProblem } = await code('auth/auth-error.js');
  const { AUTH_DELIVERY } = await code('auth/delivery.js');
  const { RESET_LINK, PasswordResetService } = await code('auth/password-reset.service.js');
  const { AuthRateLimiter } = await code('auth/auth-rate-limiter.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { AuthStore, AuthDatabaseFailure } = await code('auth/auth-store.js');
  const { SecurityNotification } = await code('auth/security-notification.js');
  const database = await instance.createDatabase();
  assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) } })).code, 0);
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(vars.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'test', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  let app, prisma, hasher, inbox, notifications;
  let now = Date.now();
  const start = async () => {
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config).overrideProvider(AUTH_CLOCK).useValue(() => new Date(now))
      .overrideProvider(RESET_LINK).useValue('https://example.test/reset');
    const module = await builder.compile();
    app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
    prisma = app.get(PrismaService); hasher = app.get(PasswordHasher);
    inbox = app.get(AUTH_DELIVERY); notifications = app.get(SecurityNotification);
  };
  const reset = async () => {
    await app?.close(); app = undefined; now = Date.now();
    for (const table of ['auth_sessions', 'auth_requests', 'auth_challenges', 'user_contacts', 'users',
      'auth_rate_events', 'auth_rate_buckets', 'auth_key_versions']) await instance.query(database, 'DELETE FROM ' + table);
    await start();
  };
  const run = (name, work) => check(name, async () => { await reset(); await work(); });
  const postRaw = (path, body, requestKey = key(), token) => {
    let r = request(app.getHttpServer()).post('/auth/' + path).set('Idempotency-Key', requestKey);
    if (token) r = r.set('Authorization', 'Bearer ' + token);
    return r.send(body);
  };
  const waitIssue = async (requestKey) => {
    for (let n = 0; n < 300; n++) {
      const row = await prisma.authRequest.findUnique({ where: { keyHash: sha256(requestKey) } });
      if (row && row.state !== 'pending') return row;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('找回后台操作未完成');
  };
  const post = async (path, body, requestKey = key(), token) => {
    const result = await postRaw(path, body, requestKey, token);
    if (path === 'password-reset-requests' && result.status === 202) await waitIssue(requestKey);
    return result;
  };
  const me = (token) => request(app.getHttpServer()).get('/auth/me').set('Authorization', 'Bearer ' + token);
  const user = async () => {
    const userId = id(), account = 'u_' + randomBytes(8).toString('hex'), contact = account + '@example.com';
    await prisma.user.create({ data: { id: userId, account, passwordHash: await hasher.hash('old correct password'),
      contacts: { create: { id: id(), type: 'email', contact, verifiedAt: new Date(now) } } } });
    return { userId, account, contact, contactType: 'email' };
  };
  const login = async (u, password = 'old correct password') =>
    post('login', { account: u.account, password });
  const issue = async (u) => {
    const response = await post('password-reset-requests', { account: u.account, contactType: 'email', contact: u.contact });
    assert.equal(response.status, 202); assert.deepEqual(response.body.data, { accepted: true });
    const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account, state: 'active' } });
    const delivered = inbox.take(challenge.id); assert.ok(delivered?.resetLink);
    const fragment = new URLSearchParams(new URL(delivered.resetLink).hash.slice(1));
    return { challengeId: fragment.get('challenge'), secret: fragment.get('secret'), password: 'new secure password' };
  };
  try {
    await run('密码修改：旧密码、重复并发、全部会话撤销、回执与通知', async () => {
      const u = await user(), first = await login(u), second = await login(u);
      assert.equal(first.status, 200); assert.equal(second.status, 200);
      const token = first.body.data.token, otherToken = second.body.data.token;
      const body = { oldPassword: 'bad password', newPassword: 'new secure password' };
      assert.equal((await post('password/change', body, key(), token)).status, 401);
      assert.equal((await me(token)).status, 200);
      body.oldPassword = 'old correct password';
      const requestKey = key();
      const results = await Promise.all([post('password/change', body, requestKey, token),
        post('password/change', body, requestKey, token)]);
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      assert.ok(results.every((r) => [200, 401, 409].includes(r.status)));
      assert.equal((await me(token)).status, 401); assert.equal((await me(otherToken)).status, 401);
      assert.equal((await login(u)).status, 401);
      const again = await login(u, body.newPassword); assert.equal(again.status, 200);
      const receipt = await request(app.getHttpServer()).get('/auth/password/change-receipts/' + requestKey)
        .set('Authorization', 'Bearer ' + again.body.data.token);
      assert.equal(receipt.status, 200); assert.deepEqual(receipt.body.data, { changed: true });
      const entry = await prisma.authRequest.findFirstOrThrow({ where: { operation: 'change_password', state: 'succeeded' } });
      await notifications.poll();
      const saved = await prisma.authRequest.findUniqueOrThrow({ where: { id: entry.id } });
      assert.equal(saved.result.notification.status, 'sent');
      assert.equal(inbox.take(entry.id).securityNotice, true);
    });
    await run('重置：未知身份受理、授权消费、会话撤销、旧密码失效与回放', async () => {
      const u = await user(), loginResponse = await login(u); assert.equal(loginResponse.status, 200);
      const unmatched = await post('password-reset-requests', { account: 'unknown_user', contactType: 'email', contact: 'unknown@example.com' });
      assert.equal(unmatched.status, 202); assert.deepEqual(unmatched.body.data, { accepted: true });
      const body = await issue(u), requestKey = key();
      assert.equal((await post('password-resets', { ...body, secret: 'A'.repeat(43) })).status, 400);
      const result = await post('password-resets', body, requestKey);
      assert.equal(result.status, 200); assert.deepEqual(result.body.data, { reset: true });
      assert.equal((await me(loginResponse.body.data.token)).status, 401);
      assert.equal((await post('password-resets', body, requestKey)).status, 200);
      assert.equal((await post('password-resets', body)).status, 400);
      assert.equal((await login(u)).status, 401); assert.equal((await login(u, body.password)).status, 200);
      const stored = JSON.stringify(await prisma.authRequest.findMany());
      assert.ok(!stored.includes(body.password)); assert.ok(!stored.includes(body.secret));
    });
    await run('重置授权过期、并发消费与跨账户隔离', async () => {
      const u = await user(), other = await user(), otherLogin = await login(other);
      const body = await issue(u), otherBody = await issue(other);
      assert.equal((await post('password-resets', { ...body, challengeId: otherBody.challengeId })).status, 400);
      assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: otherBody.challengeId } })).state, 'active');
      now += 900000;
      assert.equal((await post('password-resets', body)).status, 400);
      assert.equal((await me(otherLogin.body.data.token)).status, 200);
      now += 1000;
      const fresh = await issue(u);
      const results = await Promise.all([post('password-resets', fresh), post('password-resets', fresh)]);
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      assert.ok(results.every((r) => [200, 400, 503].includes(r.status)));
      assert.equal((await me(otherLogin.body.data.token)).status, 200);
      assert.equal((await login(u, fresh.password)).status, 200);
    });
    await run('通知失败有界重试并保留状态，不回滚已提交密码', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token;
      const original = inbox.deliver.bind(inbox);
      inbox.deliver = async () => { throw new Error('synthetic delivery failure'); };
      try {
        const result = await post('password/change', { oldPassword: 'old correct password',
          newPassword: 'new secure password' }, key(), token);
        assert.equal(result.status, 200);
        assert.equal((await me(token)).status, 401);
        const entry = await prisma.authRequest.findFirstOrThrow({ where: { operation: 'change_password', state: 'succeeded' } });
        for (let i = 0; i < 4; i++) await notifications.poll();
        const saved = await prisma.authRequest.findUniqueOrThrow({ where: { id: entry.id } });
        assert.deepEqual(saved.result.notification, { status: 'failed', attempts: 3 });
        assert.equal((await login(u, 'new secure password')).status, 200);
      } finally { inbox.deliver = original; }
    });
    await run('事务内通知入队失败回滚密码、会话与回执', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token;
      const original = notifications.enqueue.bind(notifications);
      notifications.enqueue = async () => { throw new Error('synthetic transaction failure'); };
      try {
        const result = await post('password/change', { oldPassword: 'old correct password',
          newPassword: 'new secure password' }, key(), token);
        assert.equal(result.status, 503);
        assert.equal((await me(token)).status, 200);
        assert.equal((await login(u)).status, 200);
        assert.equal((await login(u, 'new secure password')).status, 401);
        assert.equal(await prisma.authRequest.count({ where: { operation: 'change_password', state: 'succeeded' } }), 0);
      } finally { notifications.enqueue = original; }
    });

    await run('重置提交失败时挑战与会话不变，原请求可在租约到期后恢复', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token;
      const body = await issue(u), requestKey = key(), original = notifications.enqueue.bind(notifications);
      notifications.enqueue = async () => { throw new Error('synthetic transaction failure'); };
      try {
        assert.equal((await post('password-resets', body, requestKey)).status, 503);
        assert.equal((await me(token)).status, 200);
        const challenge = await prisma.authChallenge.findUniqueOrThrow({ where: { id: body.challengeId } });
        assert.equal(challenge.state, 'active');
        assert.equal((await login(u)).status, 200);
        assert.equal(await prisma.authRequest.count({ where: { operation: 'reset_password', state: 'succeeded' } }), 0);
      } finally { notifications.enqueue = original; }
      now += 31000;
      assert.equal((await post('password-resets', body, requestKey)).status, 200);
      assert.equal((await me(token)).status, 401);
      assert.equal((await login(u, body.password)).status, 200);
    });
    await run('投递失败与未知账号统一受理，失败不使旧授权提前失效', async () => {
      const u = await user(), body = await issue(u), original = inbox.deliver.bind(inbox), requestKey = key();
      let attempts = 0;
      inbox.deliver = async () => { attempts++; throw new Error('synthetic delivery failure'); };
      try {
        now += 60000;
        const payload = { account: u.account, contactType: 'email', contact: u.contact };
        const first = await post('password-reset-requests', payload, requestKey);
        const replay = await post('password-reset-requests', payload, requestKey);
        const unknown = await post('password-reset-requests', { ...payload, account: 'unknown_user', contact: 'unknown@example.com' });
        assert.equal(first.status, 202); assert.equal(replay.status, 202); assert.equal(unknown.status, 202);
        assert.deepEqual(first.body, unknown.body); assert.equal(attempts, 1);
        assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: body.challengeId } })).state, 'active');
      } finally { inbox.deliver = original; }
    });

    await run('联系目标解绑后旧重置链接不得再授权', async () => {
      const u = await user(), auth = await login(u), body = await issue(u);
      await prisma.userContact.deleteMany({ where: { userId: u.userId } });
      assert.equal((await post('password-resets', body)).status, 400);
      assert.equal((await me(auth.body.data.token)).status, 200);
      assert.equal((await login(u)).status, 200);
    });

    await run('投递成功后启用失败时仍统一受理，秘密不可消费', async () => {
      const u = await user(), store = app.get(AuthStore), originalTx = store.transaction.bind(store);
      const originalDelivery = inbox.deliver.bind(inbox);
      inbox.deliver = async (...args) => {
        await originalDelivery(...args);
        store.transaction = async () => {
          store.transaction = originalTx;
          throw new AuthDatabaseFailure(false, true);
        };
      };
      try {
        const result = await post('password-reset-requests', { account: u.account, contactType: 'email', contact: u.contact });
        assert.equal(result.status, 202); assert.deepEqual(result.body.data, { accepted: true });
        const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account } });
        assert.equal(challenge.state, 'failed');
        const delivered = inbox.take(challenge.id);
        const fragment = new URLSearchParams(new URL(delivered.resetLink).hash.slice(1));
        assert.equal((await post('password-resets', { challengeId: challenge.id,
          secret: fragment.get('secret'), password: 'new secure password' })).status, 400);
        assert.equal((await login(u)).status, 200);
      } finally { inbox.deliver = originalDelivery; store.transaction = originalTx; }
    });

    await run('重置与改密并发只允许一个旧版本成功', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token, resetBody = await issue(u);
      const changeBody = { oldPassword: 'old correct password', newPassword: 'another secure password' };
      const [resetResult, changeResult] = await Promise.all([
        post('password-resets', resetBody), post('password/change', changeBody, key(), token),
      ]);
      assert.equal([resetResult, changeResult].filter((r) => r.status === 200).length, 1);
      assert.ok([resetResult, changeResult].every((r) => [200, 400, 401, 409, 503].includes(r.status)));
      assert.equal((await me(token)).status, 401);
      const winner = resetResult.status === 200 ? resetBody.password : changeBody.newPassword;
      assert.equal((await login(u, winner)).status, 200);
      assert.equal((await login(u)).status, 401);
    });

    await run('已验证手机号可找回并使用新密码登录', async () => {
      const userId = id(), account = 'p_' + randomBytes(8).toString('hex'), contact = '+8613800138000';
      await prisma.user.create({ data: { id: userId, account, passwordHash: await hasher.hash('old correct password'),
        contacts: { create: { id: id(), type: 'phone', contact, verifiedAt: new Date(now) } } } });
      const response = await post('password-reset-requests', { account, contactType: 'phone', contact: '13800138000' });
      assert.equal(response.status, 202);
      const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account, state: 'active' } });
      const delivered = inbox.take(challenge.id);
      const fragment = new URLSearchParams(new URL(delivered.resetLink).hash.slice(1));
      assert.equal((await post('password-resets', { challengeId: challenge.id,
        secret: fragment.get('secret'), password: 'new secure password' })).status, 200);
      assert.equal((await login({ account }, 'new secure password')).status, 200);
    });

    await run('改密回执真实 AuthStore：成功、处理中、隔离、过期与依赖失败', async () => {
      const u = await user(), other = await user(), auth = await login(u), otherAuth = await login(other);
      const token = auth.body.data.token, otherToken = otherAuth.body.data.token;
      const receipt = (requestKey, bearer = token) => request(app.getHttpServer())
        .get('/auth/password/change-receipts/' + requestKey).set('Authorization', 'Bearer ' + bearer);
      const makeReceipt = async (overrides = {}) => {
        const requestKey = key();
        await prisma.authRequest.create({ data: {
          id: id(), keyHash: sha256(requestKey), operation: 'change_password', keyId: 'v1',
          fingerprint: 'a'.repeat(64), ownerToken: id(), leaseUntil: new Date(now + 30000),
          createdAt: new Date(now), expiresAt: new Date(now + 86400000), userId: u.userId,
          state: 'succeeded', statusCode: 200, result: { changed: true }, ...overrides,
        } });
        return requestKey;
      };
      const success = await makeReceipt();
      assert.deepEqual((await receipt(success)).body, { data: { changed: true } });
      const pending = await makeReceipt({ state: 'pending', statusCode: null });
      assert.equal((await receipt(pending)).status, 409);
      const cases = [
        [key(), token], [success, otherToken],
        [await makeReceipt({ operation: 'register' }), token],
        [await makeReceipt({ expiresAt: new Date(now) }), token],
        [await makeReceipt({ state: 'failed', resultCode: 'AUTHENTICATION_FAILED', statusCode: 401 }), token],
        [await makeReceipt({ state: 'pending', statusCode: null, leaseUntil: new Date(now) }), token],
      ];
      for (const [requestKey, bearer] of cases) {
        const response = await receipt(requestKey, bearer);
        assert.equal(response.status, 404); assert.equal(response.body.error.code, 'NOT_FOUND');
      }
      const weak = await post('password/change', { oldPassword: 'old correct password', newPassword: '123456' }, key(), token);
      assert.equal(weak.status, 400); assert.equal(weak.body.error.code, 'VALIDATION_ERROR');
      assert.deepEqual(weak.body.error.details, [{ path: 'newPassword', constraints: ['passwordWeak'] }]);
      assert.equal((await me(token)).status, 200);
      const runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, 'REVOKE SELECT ON ' + database + '.auth_requests FROM ?@' + "'%'", [runtimeUser]);
      try {
        const unavailable = await receipt(success);
        assert.equal(unavailable.status, 503); assert.equal(unavailable.body.error.code, 'SERVICE_UNAVAILABLE');
      } finally {
        await instance.query(database, 'GRANT SELECT ON ' + database + '.auth_requests TO ?@' + "'%'", [runtimeUser]);
      }
    });
    await run('找回挑战表写入权限故障：匹配与不匹配统一受理并保留预算', async () => {
      const u = await user(), runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      const requestKey = key(), payload = { account: u.account, contactType: 'email', contact: u.contact };
      const original = inbox.deliver.bind(inbox); let deliveries = 0;
      inbox.deliver = async (...args) => { deliveries++; return original(...args); };
      await instance.query(database, 'REVOKE INSERT ON ' + database + '.auth_challenges FROM ?@' + "'%'", [runtimeUser]);
      try {
        const matched = await post('password-reset-requests', payload, requestKey);
        const replay = await post('password-reset-requests', payload, requestKey);
        now += 61000;
        const unmatched = await post('password-reset-requests', { ...payload, account: 'unknown_user' });
        assert.equal(matched.status, 202); assert.equal(replay.status, 202); assert.equal(unmatched.status, 202);
        assert.deepEqual(matched.body, unmatched.body); assert.deepEqual(matched.body, replay.body);
        assert.equal(deliveries, 0); assert.equal(await prisma.authChallenge.count(), 0);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'send' } }), 2);
        const stored = await prisma.authRequest.findUniqueOrThrow({ where: { keyHash: sha256(requestKey) } });
        assert.equal(stored.state, 'succeeded'); assert.equal(stored.result.deliveryState, 'storage_failure');
      } finally {
        inbox.deliver = original;
        await instance.query(database, 'GRANT INSERT ON ' + database + '.auth_challenges TO ?@' + "'%'", [runtimeUser]);
      }
    });
    await run('改密账号失败预算跨会话及重启，同键不重复扣减并按期冷却', async () => {
      const u = await user(), first = await login(u), second = await login(u);
      const token = first.body.data.token, otherToken = second.body.data.token, requestKey = key();
      await new Promise((resolve, reject) => app.getHttpServer().listen(0, '::', (error) => error ? reject(error) : resolve()));
      const port = app.getHttpServer().address().port;
      const from = (host, payload, requestId, bearer) => request('http://' + host + ':' + port)
        .post('/auth/password/change').set('Authorization', 'Bearer ' + bearer).set('Idempotency-Key', requestId).send(payload);
      const body = { oldPassword: 'incorrect password 0', newPassword: 'new secure password' };
      assert.equal((await from('127.0.0.1', body, requestKey, token)).status, 401);
      assert.equal((await from('[::1]', body, requestKey, otherToken)).status, 401);
      const keys = app.get(AuthKeys);
      for (const ip of ['127.0.0.1', '::1']) {
        const bucketId = keys.digest('v1', 'rate', ['source', ip]);
        assert.ok(await prisma.authRateEvent.count({ where: { bucketId, kind: 'request' } }) > 0);
      }
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 1);
      for (let i = 1; i < 5; i++) {
        assert.equal((await from(i % 2 ? '[::1]' : '127.0.0.1',
          { ...body, oldPassword: 'incorrect password ' + i }, key(), i % 2 ? token : otherToken)).status, 401);
      }
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 5);
      await app.close(); app = undefined; await start();
      const limited = await post('password/change', { ...body, oldPassword: 'old correct password' }, key(), otherToken);
      assert.equal(limited.status, 429); assert.equal(limited.body.error.code, 'RATE_LIMITED');
      assert.ok(Number(limited.headers['retry-after']) > 0);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 5);
      now += 900001;
      assert.equal((await post('password/change', { ...body, oldPassword: 'old correct password' }, key(), token)).status, 200);
    });
    await run('改密派生不可用不计入失败预算，同一请求可恢复', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token, requestKey = key();
      const original = hasher.verify.bind(hasher), body = { oldPassword: 'old correct password', newPassword: 'new secure password' };
      hasher.verify = async () => { throw new AuthProblem('SERVICE_UNAVAILABLE'); };
      try {
        assert.equal((await post('password/change', body, requestKey, token)).status, 503);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 0);
      } finally { hasher.verify = original; }
      assert.equal((await post('password/change', body, requestKey, token)).status, 200);
    });
    await run('合法重置授权的账号弱口令返回密码错误，不消费或扣错误秘密次数', async () => {
      const u = await user(), body = await issue(u);
      const wrongSecret = await post('password-resets', { ...body, secret: 'A'.repeat(43), password: u.account });
      assert.equal(wrongSecret.status, 400); assert.equal(wrongSecret.body.error.code, 'CHALLENGE_INVALID');
      const before = await prisma.authChallenge.findUniqueOrThrow({ where: { id: body.challengeId } });
      for (const password of [u.account, u.account + '123']) {
        const rejected = await post('password-resets', { ...body, password });
        assert.equal(rejected.status, 400); assert.equal(rejected.body.error.code, 'VALIDATION_ERROR');
        assert.deepEqual(rejected.body.error.details, [{ path: 'password', constraints: ['passwordWeak'] }]);
        const after = await prisma.authChallenge.findUniqueOrThrow({ where: { id: body.challengeId } });
        assert.equal(after.state, 'active'); assert.equal(after.failedAttempts, before.failedAttempts);
      }
      const replayKey = key(), replayBody = { ...body, password: u.account };
      const firstWeak = await post('password-resets', replayBody, replayKey);
      const replayed = await post('password-resets', replayBody, replayKey);
      assert.equal(replayed.status, 400); assert.deepEqual(replayed.body, firstWeak.body);
      assert.deepEqual(replayed.body.error.details, [{ path: 'password', constraints: ['passwordWeak'] }]);
      assert.equal((await post('password-resets', { ...body, password: 'undefined123' })).status, 200);
      assert.equal((await login(u, 'undefined123')).status, 200);
    });

    await run('找回共用存储不可用时匹配与不匹配均为 503', async () => {
      const u = await user(), runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, 'REVOKE INSERT ON ' + database + '.auth_requests FROM ?@' + "'%'", [runtimeUser]);
      try {
        const payload = { account: u.account, contactType: 'email', contact: u.contact };
        const matched = await post('password-reset-requests', payload);
        const unmatched = await post('password-reset-requests', { ...payload, account: 'unknown_user' });
        assert.equal(matched.status, 503); assert.equal(unmatched.status, 503);
        assert.deepEqual(matched.body, unmatched.body);
        assert.equal(await prisma.authChallenge.count(), 0);
      } finally {
        await instance.query(database, 'GRANT INSERT ON ' + database + '.auth_requests TO ?@' + "'%'", [runtimeUser]);
      }
    });
    await run('找回准备事务提交确认丢失时不重新投递或消费授权', async () => {
      const u = await user(), store = app.get(AuthStore), service = app.get(PasswordResetService);
      await app.get(AuthRateLimiter).source('127.0.0.1');
      const original = store.transaction.bind(store), delivery = inbox.deliver.bind(inbox);
      let deliveries = 0;
      inbox.deliver = async (...args) => { deliveries++; return delivery(...args); };
      let transactions = 0;
      store.transaction = async (...args) => {
        if (++transactions === 1) return original(...args);
        store.transaction = original;
        await original(...args);
        throw new AuthDatabaseFailure(false, true);
      };
      const requestKey = key(), payload = { account: u.account, contactType: 'email', contact: u.contact };
      try {
        assert.deepEqual(await service.issue(payload, requestKey), { accepted: true });
        await waitIssue(requestKey);
        assert.equal(deliveries, 0);
        const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account } });
        assert.equal(challenge.state, 'pending');
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'send' } }), 1);
        now += 11000;
        assert.deepEqual(await service.issue(payload, requestKey), { accepted: true });
        assert.equal(deliveries, 0);
        assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).state, 'pending');
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'send' } }), 1);
      } finally { store.transaction = original; inbox.deliver = delivery; }
    });

    await run('找回挑战更新权限故障不泄漏匹配，保留不可消费状态及回执', async () => {
      const u = await user(), runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      const requestKey = key(), payload = { account: u.account, contactType: 'email', contact: u.contact };
      const original = inbox.deliver.bind(inbox); let deliveries = 0, revoked = false;
      inbox.deliver = async (...args) => {
        deliveries++; await original(...args);
        await instance.query(database, 'REVOKE UPDATE ON ' + database + '.auth_challenges FROM ?@' + "'%'", [runtimeUser]);
        revoked = true;
      };
      let challenge;
      try {
        const matched = await post('password-reset-requests', payload, requestKey);
        const replay = await post('password-reset-requests', payload, requestKey);
        now += 61000;
        const unmatched = await post('password-reset-requests', { ...payload, account: 'unknown_user' });
        assert.equal(matched.status, 202); assert.equal(replay.status, 202); assert.equal(unmatched.status, 202);
        assert.deepEqual(matched.body, unmatched.body); assert.equal(deliveries, 1);
        challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account } });
        assert.equal(challenge.state, 'pending');
        const stored = await prisma.authRequest.findUniqueOrThrow({ where: { keyHash: sha256(requestKey) } });
        assert.equal(stored.state, 'succeeded'); assert.equal(stored.result.deliveryState, 'activation_storage_failure');
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'send' } }), 2);
      } finally {
        inbox.deliver = original;
        if (revoked) await instance.query(database, 'GRANT UPDATE ON ' + database + '.auth_challenges TO ?@' + "'%'", [runtimeUser]);
      }
      const delivered = inbox.take(challenge.id);
      const fragment = new URLSearchParams(new URL(delivered.resetLink).hash.slice(1));
      assert.equal((await post('password-resets', { challengeId: challenge.id,
        secret: fragment.get('secret'), password: 'new secure password' })).status, 400);
      assert.equal((await login(u)).status, 200);
    });

    await run('找回全局身份读取故障在匹配前统一返回 503', async () => {
      const u = await user(), runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, 'REVOKE SELECT ON ' + database + '.users FROM ?@' + "'%'", [runtimeUser]);
      try {
        const payload = { account: u.account, contactType: 'email', contact: u.contact };
        const matched = await post('password-reset-requests', payload);
        const unmatched = await post('password-reset-requests', { ...payload, account: 'unknown_user' });
        assert.equal(matched.status, 503); assert.equal(unmatched.status, 503);
        assert.deepEqual(matched.body, unmatched.body);
        assert.equal(await prisma.authRequest.count({ where: { operation: 'issue_reset' } }), 0);
      } finally {
        await instance.query(database, 'GRANT SELECT ON ' + database + '.users TO ?@' + "'%'", [runtimeUser]);
      }
    });

    await run('改密派生故障且清理暂不可用时，预留过期后不误计失败', async () => {
      const u = await user(), auth = await login(u), token = auth.body.data.token, requestKey = key();
      const store = app.get(AuthStore), originalTx = store.transaction.bind(store), originalVerify = hasher.verify.bind(hasher);
      const body = { oldPassword: 'old correct password', newPassword: 'new secure password' };
      hasher.verify = async () => {
        store.transaction = async () => { store.transaction = originalTx; throw new AuthDatabaseFailure(false, true); };
        throw new AuthProblem('SERVICE_UNAVAILABLE');
      };
      try {
        assert.equal((await post('password/change', body, requestKey, token)).status, 503);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 0);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_pending' } }), 1);
      } finally { store.transaction = originalTx; hasher.verify = originalVerify; }
      for (let i = 0; i < 4; i++) {
        assert.equal((await post('password/change', { ...body, oldPassword: 'incorrect password ' + i }, key(), token)).status, 401);
      }
      assert.equal((await post('password/change', { ...body, oldPassword: 'another incorrect password' }, key(), token)).status, 429);
      now += 30001;
      assert.equal((await post('password/change', { ...body, oldPassword: 'another incorrect password' }, key(), token)).status, 401);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'change_fail' } }), 5);
      assert.equal((await post('password/change', body, key(), token)).status, 429);
    });

    await run('慢挑战 SQL 下公开响应时间不依赖账号匹配', async () => {
      const u = await user(), payload = { account: u.account, contactType: 'email', contact: u.contact };
      await instance.query(database, 'CREATE TRIGGER reset_slow_insert BEFORE INSERT ON auth_challenges FOR EACH ROW DO SLEEP(3)');
      await instance.query(database, 'CREATE TRIGGER reset_slow_update BEFORE UPDATE ON auth_challenges FOR EACH ROW DO SLEEP(3)');
      const originalDelivery = inbox.deliver.bind(inbox);
      let deliveryStarted;
      const deliveryReady = new Promise((resolve) => { deliveryStarted = resolve; });
      inbox.deliver = async (...args) => { deliveryStarted(); return originalDelivery(...args); };
      const matchedKey = key();
      try {
        const start = performance.now();
        const matched = await postRaw('password-reset-requests', payload, matchedKey);
        const matchedMs = performance.now() - start;
        await deliveryReady;
        now += 61000;
        const next = performance.now();
        const unmatched = await postRaw('password-reset-requests', { ...payload, account: 'unknown_user' });
        const unmatchedMs = performance.now() - next;
        assert.equal(matched.status, 202); assert.equal(unmatched.status, 202);
        assert.deepEqual(matched.body, unmatched.body);
        assert.ok(matchedMs < 2000 && unmatchedMs < 2000 && Math.abs(matchedMs - unmatchedMs) < 1000,
          `公开响应时间差异常: ${Math.round(matchedMs)}ms / ${Math.round(unmatchedMs)}ms`);
        await waitIssue(matchedKey);
      } finally {
        inbox.deliver = originalDelivery;
        await instance.query(database, 'DROP TRIGGER IF EXISTS reset_slow_insert');
        await instance.query(database, 'DROP TRIGGER IF EXISTS reset_slow_update');
      }
    });

    await run('已有授权且激活慢时同键重放不等待后台锁', async () => {
      const u = await user(), previous = await issue(u);
      const payload = { account: u.account, contactType: 'email', contact: u.contact }, requestKey = key();
      now += 61000;
      // A slow activation can either finish or time out depending on scheduling.
      // Inject a failure after the delay so this case deterministically checks rollback.
      const slowUpdateLock = `cl_test_${id()}`;
      await instance.query(database, `CREATE TRIGGER reset_slow_existing BEFORE UPDATE ON auth_challenges FOR EACH ROW
        BEGIN
          IF GET_LOCK('${slowUpdateLock}', 0) <> 1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic test lock unavailable';
          END IF;
          DO SLEEP(3);
          DO RELEASE_LOCK('${slowUpdateLock}');
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic slow activation failure';
        END`);
      const original = inbox.deliver.bind(inbox); let deliveryStarted;
      const deliveryReady = new Promise((resolve) => { deliveryStarted = resolve; });
      inbox.deliver = async (...args) => { await original(...args); deliveryStarted(); };
      try {
        assert.equal((await postRaw('password-reset-requests', payload, requestKey)).status, 202);
        await deliveryReady;
        let slowUpdateStarted = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          const rows = await instance.query(database, 'SELECT IS_USED_LOCK(?) AS holder', [slowUpdateLock]);
          if (rows[0].holder !== null) { slowUpdateStarted = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(slowUpdateStarted, '未观察到激活事务进入慢更新');
        const start = performance.now();
        const replay = await postRaw('password-reset-requests', payload, requestKey);
        const elapsed = performance.now() - start;
        assert.equal(replay.status, 202); assert.ok(elapsed < 2000, `同键重放等待后台锁: ${Math.round(elapsed)}ms`);
        await waitIssue(requestKey);
        assert.equal((await prisma.authChallenge.findUniqueOrThrow({ where: { id: previous.challengeId } })).state, 'active');
      } finally {
        inbox.deliver = original;
        await instance.query(database, 'DROP TRIGGER IF EXISTS reset_slow_existing');
      }
    });

    await run('慢投递和启用失败不延迟匹配账号的公开响应', async () => {
      const u = await user(), payload = { account: u.account, contactType: 'email', contact: u.contact };
      const original = inbox.deliver.bind(inbox); let delivered = false, deliveryStarted;
      const deliveryReady = new Promise((resolve) => { deliveryStarted = resolve; });
      inbox.deliver = async (...args) => {
        deliveryStarted();
        await new Promise((resolve) => setTimeout(resolve, 4000));
        delivered = true; await original(...args);
      };
      await instance.query(database, "CREATE TRIGGER reset_fail_update BEFORE UPDATE ON auth_challenges FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic activation failure'");
      const matchedKey = key();
      try {
        const start = performance.now();
        const matched = await postRaw('password-reset-requests', payload, matchedKey);
        const matchedMs = performance.now() - start;
        assert.equal(delivered, false);
        await deliveryReady;
        now += 61000;
        const next = performance.now();
        const unmatched = await postRaw('password-reset-requests', { ...payload, account: 'unknown_user' });
        const unmatchedMs = performance.now() - next;
        assert.equal(matched.status, 202); assert.equal(unmatched.status, 202);
        assert.deepEqual(matched.body, unmatched.body);
        assert.ok(matchedMs < 2000 && unmatchedMs < 2000 && Math.abs(matchedMs - unmatchedMs) < 1000,
          `公开响应时间差异常: ${Math.round(matchedMs)}ms / ${Math.round(unmatchedMs)}ms`);
        await waitIssue(matchedKey);
        const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account } });
        assert.notEqual(challenge.state, 'active');
      } finally {
        inbox.deliver = original;
        await instance.query(database, 'DROP TRIGGER IF EXISTS reset_fail_update');
      }
    });

    await run('找回激活阶段未知异常保留后台失败记录', async () => {
      const u = await user(), store = app.get(AuthStore), originalTx = store.transaction.bind(store);
      const originalDelivery = inbox.deliver.bind(inbox);
      inbox.deliver = async (...args) => {
        await originalDelivery(...args);
        store.transaction = async () => {
          store.transaction = originalTx;
          throw new AuthDatabaseFailure(false, false);
        };
      };
      try {
        const result = await post('password-reset-requests', { account: u.account, contactType: 'email', contact: u.contact });
        assert.equal(result.status, 202);
        const stored = await prisma.authRequest.findFirstOrThrow({ where: { operation: 'issue_reset' } });
        assert.equal(stored.result.deliveryState, 'background_failure');
        const challenge = await prisma.authChallenge.findFirstOrThrow({ where: { account: u.account } });
        assert.equal(challenge.state, 'pending');
        assert.equal((await login(u)).status, 200);
      } finally { inbox.deliver = originalDelivery; store.transaction = originalTx; }
    });

  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
