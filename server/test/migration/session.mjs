import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fork } from 'node:child_process';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const requestKey = () => randomBytes(24).toString('base64url');
const password = 'test session password';

// This is called only with the disposable instance and database created by the migration suite.
export async function sessionChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { AUTH_CLOCK, AuthProblem } = await code('auth/auth-error.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { SessionService } = await code('auth/session.service.js');
  const { AuthDatabaseFailure, AuthStore } = await code('auth/auth-store.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const database = await instance.createDatabase();
  const migrationEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete migrationEnv.MIGRATION_DATABASE_URL;
  delete migrationEnv.SHADOW_DATABASE_URL;
  const migrated = await migrate({ root, env: migrationEnv });
  assert.equal(migrated.code, 0, '会话测试数据库迁移失败');
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY',
    'DB_CONNECT_TIMEOUT_MS', 'DB_POOL_ACQUIRE_TIMEOUT_MS', 'DB_SOCKET_TIMEOUT_MS', 'DB_READY_TIMEOUT_MS'];
  const previous = new Map(vars.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '3001';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  const publicKey = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0]?.Value;
  assert.equal(typeof publicKey, 'string');
  process.env.DB_AUTH_RSA_PUBLIC_KEY = publicKey;
  const secret = randomBytes(32);
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', secret]]) };
  let app, prisma, hasher, sessions;
  let now = Date.now();
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(AUTH_CLOCK).useValue(() => new Date(now)).compile();
    app = module.createNestApplication();
    app.useLogger(false); configureApp(app); await app.init();
    prisma = app.get(PrismaService); hasher = app.get(PasswordHasher); sessions = app.get(SessionService);
  }
  async function reset() {
    await app?.close(); app = undefined; now = Date.now();
    for (const table of ['admin_role_audits', 'admin_user_audits', 'announcements', 'auth_sessions', 'auth_requests', 'auth_challenges', 'users',
      'auth_rate_events', 'auth_rate_buckets', 'auth_key_versions']) {
      await instance.query(database, `DELETE FROM ${table}`);
    }
    await open();
  }
  const run = (name, work) => check(name, async () => { await reset(); await work(); });
  const post = (account, secretPassword = password, key = requestKey()) =>
    request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key).send({ account, password: secretPassword });
  const me = (token) => request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
  const logout = (token) => request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${token}`);
  const makeUser = async () => {
    const userId = id(), account = `s_${randomBytes(8).toString('hex')}`;
    await prisma.user.create({ data: { id: userId, account, passwordHash: await hasher.hash(password) } });
    return { userId, account };
  };
  async function within(promise, ms, message) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
    } finally { clearTimeout(timer); }
  }
  try {
    await run('MySQL #105 管理员门控、版本竞争、会话撤销与资料公告原子性', async () => {
      const admin = await makeUser();
      const target = await makeUser();
      const outsider = await makeUser();
      await prisma.user.update({ where: { id: admin.userId }, data: { role: 'admin' } });
      const login = async (account) => {
        const response = await post(account);
        assert.equal(response.status, 200);
        return response.body.data.token;
      };
      const adminToken = await login(admin.account);
      const oldToken = await login(target.account);
      const outsideToken = await login(outsider.account);
      const headers = (query, token) => query.set('Authorization', 'Bearer ' + token);
      const get = (path, token = adminToken) => headers(request(app.getHttpServer()).get(path), token);
      const change = (operation, payload, key, token = adminToken) =>
        headers(request(app.getHttpServer()).patch('/admin/users/' + target.userId + '/' + operation), token)
          .set('Idempotency-Key', key).send(payload);
      assert.equal((await get('/admin/users', outsideToken)).status, 403);
      assert.equal((await change('status', { enabled: false, version: 0 }, requestKey(), outsideToken)).status, 403);
      const list = await get('/admin/users?account=' + target.account + '&from=2020-01-01&to=2099-01-01');
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.data.items.map(({ id: found }) => found), [target.userId]);
      assert.ok(!('passwordHash' in list.body.data.items[0]));
      assert.deepEqual((await get('/admin/users?from=2020-01-01&to=2020-02-01')).body.data.items, []);
      // 起止日为同一天按 UTC 整天匹配（含当天）；/auth/me 同时返回可读账号与昵称。
      const created = await prisma.user.findUniqueOrThrow({ where: { id: target.userId }, select: { createdAt: true } });
      const createdDay = created.createdAt.toISOString().slice(0, 10);
      const sameDay = await get('/admin/users?account=' + target.account + '&from=' + createdDay + '&to=' + createdDay);
      assert.equal(sameDay.status, 200);
      assert.deepEqual(sameDay.body.data.items.map(({ id: found }) => found), [target.userId]);
      const self = await me(adminToken);
      assert.equal(self.status, 200);
      assert.deepEqual({ userId: self.body.data.userId, account: self.body.data.account, nickname: self.body.data.nickname },
        { userId: admin.userId, account: admin.account, nickname: null });

      // 三种检索条件：ID 精确、账号前缀、昵称子串；可组合且取交集。
      assert.deepEqual((await get('/admin/users?id=' + target.userId)).body.data.items.map(({ id }) => id),
        [target.userId]);
      assert.deepEqual((await get('/admin/users?account=' + target.account.slice(0, 3))).body.data.items
        .map(({ account }) => account).filter((name) => name === target.account), [target.account]);
      // 昵称检索单独用另一个账号，避免在这里给 target 建资料行——下面要断言它「尚无资料」。
      const named = await makeUser();
      await prisma.userProfile.create({ data: { userId: named.userId, nickname: '检索昵称' } });
      assert.deepEqual((await get('/admin/users?nickname=' + encodeURIComponent('索昵'))).body.data.items
        .map(({ id }) => id), [named.userId]);
      assert.deepEqual((await get('/admin/users?id=' + outsider.userId + '&nickname=' +
        encodeURIComponent('索昵'))).body.data.items, []);

      // 分页列出全部账号（含管理员），角色可见；在线状态由有效会话推导。
      const everyone = await get('/admin/users');
      const accounts = everyone.body.data.items.map(({ account }) => account);
      assert.ok(accounts.includes(admin.account), '管理员账号也应出现在列表里');
      assert.ok(accounts.includes(outsider.account));
      assert.equal(everyone.body.data.items.find(({ id }) => id === admin.userId).role, 'admin');
      assert.equal(everyone.body.data.items.find(({ id }) => id === target.userId).online, true);
      // 从未登录过的账号不在线；这证明在线是推导值而不是「有账号就在线」。
      const idle = await makeUser();
      assert.equal((await get('/admin/users?account=' + idle.account)).body.data.items[0].online, false);

      // 目标不存在与「没有操作」必须区分：前者 404。
      assert.equal((await get('/admin/users/' + 'f'.repeat(32) + '/audit')).status, 404);

      const disableKey = requestKey();
      const disabled = await change('status', { enabled: false, version: 0 }, disableKey);
      assert.equal(disabled.status, 200);
      assert.equal(disabled.body.data.enabled, false);
      assert.deepEqual((await change('status', { enabled: false, version: 0 }, disableKey)).body, disabled.body);
      assert.equal((await me(oldToken)).status, 401);
      assert.equal((await post(target.account)).status, 401);
      assert.equal((await change('status', { enabled: true, version: 0 }, requestKey())).status, 409);
      assert.equal((await change('status', { enabled: true, version: 1 }, requestKey())).status, 200);
      assert.equal((await me(oldToken)).status, 401);
      const newToken = await login(target.account);

      const profileKey = requestKey();
      const profile = { version: 0, nickname: '新昵称' };
      const store = app.get(AuthStore);
      const transaction = store.transaction.bind(store);
      store.transaction = work => transaction(tx => work(new Proxy(tx, { get(inner, prop) {
        if (prop !== 'announcement') return Reflect.get(inner, prop);
        return new Proxy(inner.announcement, { get(delegate, method) {
          if (method === 'create') return () => { throw new Error('synthetic-announcement-failure'); };
          return Reflect.get(delegate, method);
        } });
      } })));
      try { assert.equal((await change('profile', profile, profileKey)).status, 503); }
      finally { store.transaction = transaction; }
      assert.equal(await prisma.userProfile.findUnique({ where: { userId: target.userId } }), null);
      assert.equal(await prisma.adminUserAudit.count(), 2);

      const [saved, replay] = await Promise.all([
        change('profile', profile, profileKey), change('profile', profile, profileKey),
      ]);
      assert.equal(saved.status, 200);
      assert.deepEqual(replay.body, saved.body);
      assert.equal((await change('profile', { ...profile, nickname: '另一个昵称' }, profileKey)).status, 409);
      assert.equal((await change('profile', { version: 0, grade: '旧版本' }, requestKey())).status, 409);
      assert.equal((await get('/users/me', newToken)).body.data.nickname, '新昵称');
      assert.equal((await change('profile', { version: 1, nickname: profile.nickname }, requestKey())).status, 400);
      const inbox = await get('/announcements', newToken);
      assert.deepEqual(inbox.body.data.items.map(({ id: found }) => found), [saved.body.data.announcementId]);
      assert.ok(!inbox.body.data.items[0].body.includes(profile.nickname));
      assert.deepEqual((await get('/announcements', outsideToken)).body.data.items, []);
      const audit = await get('/admin/users/' + target.userId + '/audit');
      assert.equal(audit.body.data.items.length, 3);
      assert.equal(audit.body.data.nextBefore, null);
      assert.equal(audit.body.data.items[0].changedFields, 'nickname');
      assert.equal(audit.body.data.items[0].actorAccount, admin.account);
      // 补足超过一页的审计记录，验证真实 SQL 游标分页不会截断在 30 条。
      await prisma.adminUserAudit.createMany({ data: Array.from({ length: 32 }, (_, index) => ({
        id: id(), actorId: admin.userId, targetId: target.userId, keyHash: randomBytes(32).toString('hex'),
        fingerprint: 'a'.repeat(64), operation: 'status', changedFields: null, enabled: false,
        version: 100 + index, announcementId: null, createdAt: new Date(now - 1000 - index),
      })) });
      const filtered = await get('/admin/users?account=' + target.account + '&page=1');
      assert.equal(filtered.body.data.total, 1);
      const numberedAudit = await get('/admin/users/' + target.userId + '/audit?page=2');
      assert.equal(numberedAudit.body.data.total, 35);
      assert.equal(numberedAudit.body.data.items.length, 15);
      const firstAudit = await get('/admin/users/' + target.userId + '/audit');
      assert.equal(firstAudit.body.data.items.length, 30);
      const cursor = firstAudit.body.data.nextBefore;
      assert.equal(cursor, firstAudit.body.data.items.at(-1).id);
      const nextAudit = await get('/admin/users/' + target.userId + '/audit?before=' + cursor);
      assert.equal(nextAudit.status, 200);
      assert.equal(nextAudit.body.data.items.length, 5);
      assert.equal(nextAudit.body.data.nextBefore, null);
      assert.equal(new Set([...firstAudit.body.data.items, ...nextAudit.body.data.items].map(({ id: found }) => found)).size, 35);
    });
    await run('MySQL #105 管理员角色授予与收回写审计并撤销会话', async () => {
      const { changeRole } = await import('../../scripts/admin-account.mjs');
      const candidate = await makeUser();
      const operator = 'script:test@host';
      // 先登录一次，用来证明收回会立刻让既有令牌失效，而不是等下次登录。
      const token = (await post(candidate.account)).body.data.token;
      assert.equal((await me(token)).status, 200);

      const granted = await changeRole({ prisma, operation: 'grant', account: candidate.account,
        operator, reason: '发放管理测试账号' });
      assert.equal(granted.outcome, 'granted');
      assert.equal((await prisma.user.findUnique({ where: { id: candidate.userId } })).role, 'admin');
      const grantAudit = await prisma.adminRoleAudit.findMany({ where: { targetId: candidate.userId } });
      assert.equal(grantAudit.length, 1);
      assert.deepEqual({ operation: grantAudit[0].operation, previousRole: grantAudit[0].previousRole,
        role: grantAudit[0].role, operator: grantAudit[0].operator, reason: grantAudit[0].reason },
      { operation: 'grant', previousRole: 'user', role: 'admin', operator, reason: '发放管理测试账号' });
      // 授予不改安全版本，既有会话继续有效。
      assert.equal((await me(token)).status, 200);

      // 重复授予是幂等的：不写审计、不改数据。
      assert.equal((await changeRole({ prisma, operation: 'grant', account: candidate.account,
        operator, reason: '重复' })).outcome, 'unchanged');
      assert.equal(await prisma.adminRoleAudit.count({ where: { targetId: candidate.userId } }), 1);

      const revoked = await changeRole({ prisma, operation: 'revoke', account: candidate.account, operator });
      assert.equal(revoked.outcome, 'revoked');
      const after = await prisma.user.findUnique({ where: { id: candidate.userId } });
      assert.equal(after.role, 'user');
      assert.equal(after.securityVersion, 1, '收回必须递增安全版本');
      assert.equal((await me(token)).status, 401, '收回必须让既有令牌立即失效');
      const revokeAudit = await prisma.adminRoleAudit.findMany({ where: { targetId: candidate.userId },
        orderBy: { createdAt: 'desc' } });
      assert.equal(revokeAudit.length, 2);
      assert.equal(revokeAudit[0].operation, 'revoke');
      assert.equal(revokeAudit[0].securityVersion, 1);

      // 收回后不能用原密码自动拿回管理权限。
      assert.equal((await changeRole({ prisma, operation: 'revoke', account: candidate.account,
        operator })).outcome, 'unchanged');
      assert.equal((await changeRole({ prisma, operation: 'grant', account: 'nobody_here',
        operator })).outcome, 'missing');
      // 审计只追加：没有任何删除路径被这条测试走到，行数保持两条。
      assert.equal(await prisma.adminRoleAudit.count({ where: { targetId: candidate.userId } }), 2);
    });
    await run('MySQL 公告并发防重、审计、定向隔离及角色撤销', async () => {
      const publisher = await makeUser();
      const alice = await makeUser();
      const bob = await makeUser();
      await prisma.user.update({ where: { id: publisher.userId }, data: { role: 'admin' } });
      const loginAs = async ({ account }) => {
        const response = await post(account);
        assert.equal(response.status, 200);
        return 'Bearer ' + response.body.data.token;
      };
      const admin = await loginAs(publisher);
      const recipient = await loginAs(alice);
      const unrelated = await loginAs(bob);
      const publish = (actor, payload, key) => request(app.getHttpServer()).post('/admin/announcements')
        .set('Authorization', actor).set('Idempotency-Key', key).send(payload);
      const read = (actor, path = '/announcements') => request(app.getHttpServer()).get(path).set('Authorization', actor);
      const all = { audience: 'all', title: '全员公告', body: '系统维护' };
      const targeted = { audience: 'account', account: alice.account, title: '定向公告', body: '个人消息' };
      assert.equal((await publish(recipient, all, requestKey())).status, 403);
      const key = requestKey();
      const [first, retry] = await Promise.all([publish(admin, all, key), publish(admin, all, key)]);
      assert.equal(first.status, 201);
      assert.equal(retry.status, 201);
      assert.deepEqual(retry.body, first.body);
      assert.equal((await publish(admin, targeted, key)).status, 409);
      const personal = await publish(admin, targeted, requestKey());
      assert.equal(personal.status, 201);
      assert.equal(personal.body.data.targetId, alice.userId);
      const history = await read(admin, '/admin/announcements');
      assert.equal(history.status, 200);
      assert.equal(history.body.data.items.length, 2);
      assert.ok(history.body.data.items.every((item) => item.publisherId === publisher.userId));
      assert.deepEqual((await read(recipient)).body.data.items.map(({ title }) => title).sort(), ['全员公告', '定向公告'].sort());
      assert.deepEqual((await read(unrelated)).body.data.items.map(({ title }) => title), ['全员公告']);
      const marker = ({ id, publishedAt }) => ({ id, publishedAt });
      const recipientPage = (await read(recipient)).body.data.items;
      const markerPath = '/announcements/markers';
      for (const [actor, expected] of [[recipient, recipientPage], [unrelated, [first.body.data]]]) {
        const markers = await read(actor, markerPath);
        assert.equal(markers.status, 200);
        assert.equal(markers.headers['cache-control'], 'no-store');
        assert.deepEqual(markers.body.data, { items: expected.map(marker), nextBefore: null });
      }
      assert.equal((await read(unrelated, '/announcements?before=' + personal.body.data.id)).status, 400);
      assert.equal((await read(unrelated, markerPath + '?before=' + personal.body.data.id)).status, 400);
      const sameTime = new Date('2025-01-01T00:00:00Z');
      const seed = Array.from({ length: 50 }, (_, index) => ({
        id: id(), publisherId: publisher.userId, keyHash: randomBytes(32).toString('hex'),
        fingerprint: 'a'.repeat(64), title: '分页 ' + index, body: '正文', publishedAt: sameTime,
      }));
      await prisma.announcement.createMany({ data: seed });
      const numbered = (await read(admin, '/admin/announcements?page=2')).body.data;
      assert.equal(numbered.total, seed.length + history.body.data.items.length);
      assert.equal(numbered.page, 2);
      assert.equal(numbered.items.length, 20);
      assert.equal((await read(recipient, '/announcements?page=1')).status, 400);
      assert.equal((await read(recipient, markerPath + '?page=1')).status, 400);
      const page = (await read(recipient)).body.data;
      assert.equal(page.items.length, 50);
      assert.equal(page.nextBefore, page.items.at(-1).id);
      const next = (await read(recipient, '/announcements?before=' + page.nextBefore)).body.data;
      assert.deepEqual((await read(recipient, markerPath)).body.data,
        { items: page.items.map(marker), nextBefore: page.nextBefore });
      assert.deepEqual((await read(recipient, markerPath + '?before=' + page.nextBefore)).body.data,
        { items: next.items.map(marker), nextBefore: next.nextBefore });
      assert.equal(next.items.length, 2);
      assert.equal(next.nextBefore, null);
      assert.deepEqual([...page.items, ...next.items].slice(2).map((item) => item.id),
        seed.map((item) => item.id).sort().reverse());
      await prisma.user.update({ where: { id: publisher.userId }, data: { role: 'user' } });
      assert.equal((await publish(admin, all, key)).status, 403);
      assert.equal((await read(admin, '/admin/announcements')).status, 403);
    });
    await run('MySQL 登录、幂等冲突、替代签发、多会话、并发登出及期限', async () => {
      const user = await makeUser(), loginKey = requestKey();
      const wrong = await post(user.account, 'wrong test password');
      assert.equal(wrong.status, 401);
      await prisma.user.update({ where: { id: user.userId }, data: { enabled: false, securityVersion: { increment: 1 } } });
      const disabled = await post(user.account);
      assert.equal(disabled.status, 401); assert.deepEqual(disabled.body, wrong.body);
      await prisma.user.update({ where: { id: user.userId }, data: { enabled: true } });
      const first = await post(user.account, password, loginKey); assert.equal(first.status, 200);
      assert.equal((await post(user.account, 'different password', loginKey)).status, 409);
      const other = await post(user.account); assert.equal(other.status, 200);
      const replacement = await post(user.account, password, loginKey); assert.equal(replacement.status, 200);
      const oldToken = first.body.data.token, token = replacement.body.data.token, otherToken = other.body.data.token;
      assert.notEqual(oldToken, token);
      assert.equal((await me(oldToken)).status, 401);
      assert.equal((await me(token)).status, 200);
      assert.equal((await me(otherToken)).status, 200);
      const results = await Promise.all([logout(token), logout(token), me(token)]);
      assert.equal(results[0].status, 200); assert.equal(results[1].status, 200);
      assert.ok([200, 401].includes(results[2].status));
      assert.equal((await me(token)).status, 401);
      assert.equal((await me(otherToken)).status, 200);
      now += 86400000;
      assert.equal((await me(otherToken)).status, 401);
      const absolute = await post(user.account); assert.equal(absolute.status, 200);
      const issuedAt = now;
      for (let interval = 1; interval <= 7; interval++) {
        now = issuedAt + interval * 23 * 3600000;
        assert.equal((await me(absolute.body.data.token)).status, 200);
      }
      // The last successful use is only seven hours earlier: this isolates the absolute deadline.
      now = issuedAt + 7 * 86400000;
      assert.equal((await me(absolute.body.data.token)).status, 401);
    });

    await run('未知账号失败预算持久化，拒绝尝试不延长冷却', async () => {
      const account = `u_${randomBytes(8).toString('hex')}`;
      for (let i = 0; i < 5; i++) assert.equal((await post(account, `wrong password ${i}`)).status, 401);
      const first = await post(account); assert.equal(first.status, 429);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 5);
      now += 1000;
      const retry = await post(account); assert.equal(retry.status, 429);
      assert.ok(Number(retry.headers['retry-after']) < Number(first.headers['retry-after']));
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 5);
      now += 900000;
      assert.equal((await post(account)).status, 401);
    });

    await run('密码派生不可用不消耗失败预算，原请求恢复后可重试', async () => {
      const user = await makeUser(), key = requestKey(), original = hasher.verify.bind(hasher);
      hasher.verify = async () => { throw new AuthProblem('SERVICE_UNAVAILABLE'); };
      try {
        for (let i = 0; i < 5; i++) {
          const result = await post(user.account, password, key);
          assert.equal(result.status, 503); assert.equal(result.body.error.code, 'SERVICE_UNAVAILABLE');
          assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
        }
      } finally { hasher.verify = original; }
      assert.equal((await post(user.account, password, key)).status, 200);
      assert.equal(await prisma.authSession.count({ where: { userId: user.userId } }), 1);
    });
    await run('签发权限故障确认回滚后释放预算，恢复后可登录', async () => {
      const user = await makeUser(), key = requestKey();
      const runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, `REVOKE INSERT ON \`${database}\`.\`auth_sessions\` FROM ?@'%'`, [runtimeUser]);
      try {
        for (let i = 0; i < 6; i++) {
          const result = await post(user.account, password, key);
          assert.equal(result.status, 503); assert.equal(result.body.error.code, 'SERVICE_UNAVAILABLE');
          assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
          now += 31000;
        }
        for (let i = 0; i < 5; i++) {
          assert.equal((await post(user.account)).status, 503);
          assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
        }
      } finally {
        await instance.query(database, `GRANT INSERT ON \`${database}\`.\`auth_sessions\` TO ?@'%'`, [runtimeUser]);
      }
      assert.equal((await post(user.account, password, key)).status, 200);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
      assert.equal(await prisma.authSession.count({ where: { userId: user.userId } }), 1);
    });

    await run('签发故障且无法确认清理时，同请求重试只保留一次预算', async () => {
      const user = await makeUser(), key = requestKey();
      const runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, `REVOKE INSERT ON \`${database}\`.\`auth_sessions\` FROM ?@'%'`, [runtimeUser]);
      await instance.query(database, `REVOKE DELETE ON \`${database}\`.\`auth_rate_events\` FROM ?@'%'`, [runtimeUser]);
      try {
        for (let i = 0; i < 6; i++) {
          assert.equal((await post(user.account, password, key)).status, 503);
          assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 1);
          now += 31000;
        }
      } finally {
        await instance.query(database, `GRANT INSERT ON \`${database}\`.\`auth_sessions\` TO ?@'%'`, [runtimeUser]);
        await instance.query(database, `GRANT DELETE ON \`${database}\`.\`auth_rate_events\` TO ?@'%'`, [runtimeUser]);
      }
      assert.equal((await post(user.account, password, key)).status, 200);
      assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
    });

    await run('签发提交后响应丢失时，同请求替代签发并撤销旧会话', async () => {
      const user = await makeUser(), key = requestKey(), store = app.get(AuthStore);
      const original = store.transaction.bind(store);
      let lostToken;
      store.transaction = async (...args) => {
        const result = await original(...args);
        if (result?.token && !lostToken) { lostToken = result.token; throw new AuthDatabaseFailure(false); }
        return result;
      };
      try {
        assert.equal((await post(user.account, password, key)).status, 503);
        assert.equal((await me(lostToken)).status, 200);
        const retry = await post(user.account, password, key);
        assert.equal(retry.status, 200); assert.equal((await me(lostToken)).status, 401);
        assert.equal((await me(retry.body.data.token)).status, 200);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
      } finally { store.transaction = original; }
    });

    await run('旧执行者派生故障不能删除接管者的预留预算', async () => {
      const user = await makeUser(), key = requestKey(), original = hasher.verify.bind(hasher);
      let firstEntered, secondEntered, releaseFirst, releaseSecond, calls = 0;
      const firstStarted = new Promise((resolveStarted) => { firstEntered = resolveStarted; });
      const secondStarted = new Promise((resolveStarted) => { secondEntered = resolveStarted; });
      const firstGate = new Promise((resolveGate) => { releaseFirst = resolveGate; });
      const secondGate = new Promise((resolveGate) => { releaseSecond = resolveGate; });
      hasher.verify = async (...args) => {
        if (++calls === 1) { firstEntered(); await firstGate; throw new AuthProblem('SERVICE_UNAVAILABLE'); }
        secondEntered(); await secondGate; return original(...args);
      };
      const first = post(user.account, password, key).then((response) => response);
      let second;
      try {
        await within(firstStarted, 10000, '第一次验密未进入'); now += 31000;
        second = post(user.account, password, key).then((response) => response);
        await within(secondStarted, 10000, '接管验密未进入');
        releaseFirst(); assert.equal((await first).status, 503);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 1);
        releaseSecond(); assert.equal((await second).status, 200);
        assert.equal(await prisma.authRateEvent.count({ where: { kind: 'login_fail' } }), 0);
      } finally { releaseFirst(); releaseSecond(); await Promise.allSettled([first, second]); hasher.verify = original; }
    });

    await run('过期预留重新计入窗口，不能绕过其他失败记录的限流', async () => {
      const user = await makeUser(), key = requestKey(), original = hasher.verify.bind(hasher);
      let entered, resume;
      const started = new Promise((resolveStarted) => { entered = resolveStarted; });
      const gate = new Promise((resolveGate) => { resume = resolveGate; });
      hasher.verify = async (...args) => { entered(); await gate; return original(...args); };
      const pending = post(user.account, password, key).then((response) => response);
      try {
        await within(started, 10000, '验密未进入'); now += 900000;
        hasher.verify = original;
        for (let i = 0; i < 5; i++) assert.equal((await post(user.account, `wrong password ${i}`)).status, 401);
        assert.equal((await post(user.account, password, key)).status, 429);
      } finally { resume(); await pending; hasher.verify = original; }
    });
    await run('首次和替代签发期间改密、禁用或安全版本变化均拒绝', async () => {
      for (const replacement of [false, true]) for (const change of ['version', 'password', 'disabled']) {
        const user = await makeUser(), key = requestKey();
        if (replacement) assert.equal((await post(user.account, password, key)).status, 200);
        const before = await prisma.authSession.count({ where: { userId: user.userId } });
        let entered, resume;
        const started = new Promise((resolveStarted) => { entered = resolveStarted; });
        const gate = new Promise((resolveGate) => { resume = resolveGate; });
        const original = hasher.verify.bind(hasher);
        hasher.verify = async (...args) => { const valid = await original(...args); entered(); await gate; return valid; };
        const pending = post(user.account, password, key).then((response) => response);
        try {
          await within(started, 10000, '验密未进入');
          if (change === 'password') {
            await prisma.user.update({ where: { id: user.userId }, data: {
              passwordHash: await hasher.hash('replacement test password'), securityVersion: { increment: 1 },
            } });
          } else if (change === 'disabled') {
            await prisma.user.update({ where: { id: user.userId }, data: { enabled: false, securityVersion: { increment: 1 } } });
            await prisma.user.update({ where: { id: user.userId }, data: { enabled: true } });
          } else {
            await prisma.user.update({ where: { id: user.userId }, data: { securityVersion: { increment: 1 } } });
          }
        } finally { resume(); }
        try {
          assert.equal((await pending).status, 401, `${replacement}/${change}`);
          assert.equal(await prisma.authSession.count({ where: { userId: user.userId } }), before);
        } finally { hasher.verify = original; }
      }
    });

    await run('业务事务与登出按用户及会话锁串行，已提交写入不回滚', async () => {
      const user = await makeUser(), logged = await post(user.account); assert.equal(logged.status, 200);
      const token = logged.body.data.token, identity = await sessions.authenticate(token);
      let entered, resume;
      const locked = new Promise((resolveLocked) => { entered = resolveLocked; });
      const gate = new Promise((resolveGate) => { resume = resolveGate; });
      const write = prisma.$transaction(async (tx) => {
        await sessions.authorizeWrite(tx, identity); entered(); await gate;
        await tx.user.update({ where: { id: user.userId }, data: { role: 'tested' } });
      }, { timeout: 5000 });
      await within(locked, 3000, '写事务未取得授权锁');
      let done = false;
      const out = logout(token).then((response) => { done = true; return response; });
      try {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
        assert.equal(done, false, '登出不能在持有授权锁的写事务之前提交');
      } finally { resume(); }
      await write;
      assert.equal((await out).status, 200);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.userId } })).role, 'tested');
      await assert.rejects(prisma.$transaction((tx) => sessions.authorizeWrite(tx, identity)),
        (error) => error.code === 'AUTHENTICATION_FAILED');
    });

    await run('已有旧快照时登出或禁用后，写事务使用当前锁定数据拒绝授权', async () => {
      const isolationSetting = await instance.query(database, 'SELECT @@global.transaction_isolation AS isolationLevel');
      assert.equal(isolationSetting[0].isolationLevel, 'REPEATABLE-READ', '默认隔离级别不是 REPEATABLE READ');
      for (const isolation of ['default', 'RepeatableRead', 'ReadCommitted']) {
        for (const action of ['logout', 'disable']) {
          const user = await makeUser(), logged = await post(user.account);
          assert.equal(logged.status, 200);
          const token = logged.body.data.token, identity = await sessions.authenticate(token);
          const options = { timeout: 10000, ...(isolation === 'default' ? {} : { isolationLevel: isolation }) };
          await prisma.$transaction(async (tx) => {
            // Ordinary read establishes the transaction snapshot before the security change.
            assert.equal((await tx.user.findUniqueOrThrow({ where: { id: user.userId } })).enabled, true);
            if (action === 'logout') {
              assert.equal((await logout(token)).status, 200);
            } else {
              await prisma.user.update({ where: { id: user.userId }, data: {
                enabled: false, securityVersion: { increment: 1 },
              } });
            }
            assert.equal((await me(token)).status, 401);
            // Prove that ordinary reads in this transaction still observe the old snapshot.
            if (isolation !== 'ReadCommitted') {
              if (action === 'logout') {
                const stale = await tx.authSession.findUniqueOrThrow({ where: { id: identity.sessionId } });
                assert.equal(stale.revokedAt, null);
              } else {
                const stale = await tx.user.findUniqueOrThrow({ where: { id: user.userId } });
                assert.equal(stale.enabled, true);
              }
            }
            let refused = false;
            try {
              await sessions.authorizeWrite(tx, identity);
              await tx.user.update({ where: { id: user.userId }, data: { role: 'forbidden' } });
            } catch (error) {
              assert.equal(error.code, 'AUTHENTICATION_FAILED');
              refused = true;
            }
            assert.equal(refused, true, `${isolation}/${action}: revoked session authorized`);
          }, options);
          assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.userId } })).role, 'user');
        }
      }
    });
    await run('独立服务进程重启后会话有效且撤销后失效', async () => {
      const user = await makeUser(), logged = await post(user.account); assert.equal(logged.status, 200);
      const token = logged.body.data.token;
      const child = fork(resolve(root, 'test/migration/session-child.mjs'), [], {
        cwd: root, env: { ...process.env, SESSION_TEST_KEY: secret.toString('base64url') },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      try {
        const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
        const response = new Promise((resolveResponse, reject) => {
          child.on('message', (message) => {
            if (message?.ready) child.send({ token });
            else resolveResponse(message);
          });
          child.once('error', reject);
          child.once('exit', (code) => { if (code !== 0) reject(new Error('会话重启子进程失败')); });
        });
        assert.deepEqual(await within(response, 15000, '会话重启子进程超时'), { before: 200, logout: 200, after: 401 });
        assert.equal(await within(exited, 5000, '会话重启子进程未退出'), 0);
      } finally {
        if (child.exitCode === null) child.kill();
      }
      assert.equal((await me(token)).status, 401);
    });

    await run('数据库表权限故障有界拒绝，探针保持独立', async () => {
      const user = await makeUser(), logged = await post(user.account); assert.equal(logged.status, 200);
      const token = logged.body.data.token;
      const runtimeUser = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
      assert.match(runtimeUser, /^r_[a-f0-9]{12}$/);
      await instance.query(database, `REVOKE SELECT ON \`${database}\`.\`auth_sessions\` FROM ?@'%'`, [runtimeUser]);
      try {
        const start = Date.now();
        const auth = await me(token), out = await logout(token);
        assert.equal(auth.status, 503); assert.equal(auth.body.error.code, 'SERVICE_UNAVAILABLE');
        assert.equal(out.status, 503); assert.equal(out.body.error.code, 'SERVICE_UNAVAILABLE');
        assert.ok(Date.now() - start < 10000);
        assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
        assert.equal((await request(app.getHttpServer()).get('/readyz')).status, 200);
      } finally {
        await instance.query(database, `GRANT SELECT ON \`${database}\`.\`auth_sessions\` TO ?@'%'`, [runtimeUser]);
      }
    });

    await run('数据库不可达时登录、鉴权、登出有界返回 503，健康探针语义不变', async () => {
      const oldUrl = process.env.DATABASE_URL;
      await app.close(); app = undefined;
      const target = new URL(oldUrl); target.hostname = '127.0.0.1'; target.port = '1';
      process.env.DATABASE_URL = target.toString();
      process.env.DB_CONNECT_TIMEOUT_MS = '500'; process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1000';
      process.env.DB_SOCKET_TIMEOUT_MS = '1000'; process.env.DB_READY_TIMEOUT_MS = '1000';
      try {
        await open();
        const token = randomBytes(32).toString('base64url'), start = Date.now();
        for (const response of [await post('unknown_user'), await me(token), await logout(token)]) {
          assert.equal(response.status, 503); assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
        }
        assert.ok(Date.now() - start < 10000);
        assert.equal((await request(app.getHttpServer()).get('/healthz')).status, 200);
        const ready = await request(app.getHttpServer()).get('/readyz');
        assert.equal(ready.status, 503); assert.equal(ready.body.error.code, 'NOT_READY');
      } finally { await app?.close(); app = undefined; process.env.DATABASE_URL = oldUrl; }
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
