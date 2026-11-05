import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL, URLSearchParams } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

export async function passwordSecurityChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { AUTH_CLOCK } = await code('auth/auth-error.js');
  const { AUTH_DELIVERY } = await code('auth/delivery.js');
  const { RESET_LINK } = await code('auth/password-reset.service.js');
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
  const post = (path, body, requestKey = key(), token) => {
    let r = request(app.getHttpServer()).post('/auth/' + path).set('Idempotency-Key', requestKey);
    if (token) r = r.set('Authorization', 'Bearer ' + token);
    return r.send(body);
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
          throw new AuthDatabaseFailure(false);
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

  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
