import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';

/** 在真实聚合 SQL 发出后扣留该连接的响应，其他连接正常透传。 */
async function proxyFor(target) {
  const sockets = new Set();
  const fault = { enabled: false, client: null };
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    let stalled = false;
    let tail = Buffer.alloc(0);
    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', close);
      socket.on('close', close);
    }
    client.on('data', (chunk) => {
      const inspected = Buffer.concat([tail, chunk]);
      if (fault.enabled && !fault.client && inspected.includes('SUM(amount_minor)')) {
        stalled = true;
        fault.client = client;
      }
      tail = inspected.subarray(Math.max(0, inspected.length - 32));
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => { if (!stalled) client.write(chunk); });
  });
  await new Promise((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).on('error', reject));
  return { fault, port: server.address().port, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolveClose) => server.close(resolveClose));
  } };
}

export async function budgetPoolChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { BudgetReadPrismaService } = await code('budgets/budget-read-prisma.service.js');

  for (const poolSize of [1, 10]) await check(`预算聚合故障：业务池大小 ${poolSize} 时其他账号仍可鉴权和写入`, async () => {
    const db = await instance.createDatabase();
    const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
    delete env.MIGRATION_DATABASE_URL;
    delete env.SHADOW_DATABASE_URL;
    const deployed = await migrate({ root, env });
    assert.equal(deployed.code, 0, deployed.output);
    const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'DB_POOL_SIZE',
      'DB_SOCKET_TIMEOUT_MS', 'DB_CONNECT_TIMEOUT_MS', 'DB_POOL_ACQUIRE_TIMEOUT_MS'];
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    let proxy, app;
    try {
      const target = new URL(await instance.runtimeUrl(db));
      proxy = await proxyFor(target);
      const endpoint = new URL(target.href);
      // 代理监听在本测试进程的回环；沿用实例主机（外部实例下是 mysql）只会得到 ECONNREFUSED。
      endpoint.hostname = '127.0.0.1';
      endpoint.port = String(proxy.port);
      process.env.NODE_ENV = 'test';
      process.env.PORT = '3001';
      process.env.DATABASE_URL = endpoint.href;
      process.env.DB_POOL_SIZE = String(poolSize);
      process.env.DB_SOCKET_TIMEOUT_MS = '30000';
      process.env.DB_CONNECT_TIMEOUT_MS = '1000';
      process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1500';
      process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(db,
        "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
      const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
      const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(auth)
        .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
      app = module.createNestApplication();
      app.useLogger(false);
      configureApp(app);
      await app.init();
      const prisma = app.get(PrismaService);
      const password = 'isolated budget pool fixture password';
      const passwordHash = await app.get(PasswordHasher).hash(password);
      const users = ['owner', 'peer'].map((suffix) => ({ id: ledgerId(), account: `budget_pool_${suffix}`, passwordHash }));
      await prisma.user.createMany({ data: users });
      const http = request(app.getHttpServer());
      const login = async (account) => (await http.post('/auth/login').set('Idempotency-Key', ledgerKey())
        .send({ account, password }).expect(200)).body.data.token;
      const owner = await login(users[0].account);
      const peer = await login(users[1].account);
      const otherSession = await login(users[0].account);
      const get = (token = owner) => http.get('/budgets?period=week&start=2027-03-01').set('Authorization', `Bearer ${token}`);
      const input = { period: 'week', start: '2027-03-01', amount: '20.00', expectedVersion: 0 };
      const entry = { direction: 'expense', occurredOn: '2027-03-02', amount: '1.00' };
      const ownEntry = { direction: 'expense', occurredOn: '2027-03-10', amount: '2.00' };
      const budgetKey = ledgerKey(), entryKey = ledgerKey(), ownEntryKey = ledgerKey();
      const put = () => http.put('/budgets').set('Authorization', `Bearer ${peer}`)
        .set('Idempotency-Key', budgetKey).send(input);
      const post = () => http.post('/ledger/entries').set('Authorization', `Bearer ${peer}`)
        .set('Idempotency-Key', entryKey).send(entry);
      const postOwn = () => http.post('/ledger/entries').set('Authorization', `Bearer ${owner}`)
        .set('Idempotency-Key', ownEntryKey).send(ownEntry);

      if (poolSize === 1) {
        // 确定性地在只读授权前/快照建立后撤销，验证隔离池没有放松撤销语义。
        const reads = app.get(BudgetReadPrismaService);
        for (const [phase, expected] of [['users', 401], ['auth_sessions', 200]]) {
          const token = await login(users[0].account);
          const transaction = reads.$transaction.bind(reads);
          let release, reached, interrupted = false;
          const gate = new Promise((resolveGate) => { release = resolveGate; });
          const entered = new Promise((resolveEntered) => { reached = resolveEntered; });
          reads.$transaction = (work, options) => transaction((tx) => work(new Proxy(tx, {
            get(target, property, receiver) {
              if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
              return async (sql, ...args) => {
                const text = Array.isArray(sql) ? sql.join('') : (sql?.sql ?? '');
                if (!interrupted && !text.includes('FOR UPDATE') && text.includes(`FROM ${phase}`)) {
                  interrupted = true;
                  reached();
                  await gate;
                }
                return target.$queryRaw(sql, ...args);
              };
            },
          })), options);
          const pending = get(token).timeout(10000).then((response) => response);
          try {
            await Promise.race([entered, delay(4000).then(() => { throw new Error('未到达只读授权检查'); })]);
            const hash = createHash('sha256').update(token).digest('hex');
            const changed = await instance.query(db, 'UPDATE auth_sessions SET revoked_at = NOW(3) WHERE token_hash = ?', [hash]);
            assert.equal(Number(changed.affectedRows), 1);
            release();
            assert.equal((await pending).status, expected);
          } finally {
            release();
            reads.$transaction = transaction;
            await pending.catch(() => {});
          }
          await get(token).expect(401);
        }
      }

      proxy.fault.enabled = true;
      const stalled = get().timeout(15000).then((response) => response);
      let stalledFinished = false;
      void stalled.then(() => { stalledFinished = true; }, () => { stalledFinished = true; });
      const waiters = [];
      try {
        for (let i = 0; i < 200 && !proxy.fault.client; i++) await delay(25);
        assert.ok(proxy.fault.client, '必须先观察真实聚合 SQL 才能测试故障隔离');
        for (let i = 0; i < 10; i++) waiters.push(get().timeout(12000).then((response) => response));
        // 等待其他预算请求经历读取池争用；这些请求不得占住共享业务池。
        for (const response of await Promise.all(waiters)) assert.equal(response.status, 503);
        assert.equal(stalledFinished, false, '验证期间首个聚合必须仍在等待');
        const started = Date.now();
        await http.get('/auth/me').set('Authorization', `Bearer ${peer}`).expect(200);
        const written = await put().expect(200);
        const created = await post().expect(201);
        const ownCreated = await postOwn().expect(201);
        await http.post('/auth/logout').set('Authorization', `Bearer ${otherSession}`).expect(200);
        assert.ok(Date.now() - started < 5000, '鉴权与写入不应等待预算聚合连接');
        assert.equal(stalledFinished, false, '写入完成时聚合必须仍被扣留');
        proxy.fault.enabled = false;
        proxy.fault.client.destroy();
        assert.equal((await stalled).status, 503);
        const recovered = await get().expect(200);
        assert.equal(recovered.body.data.progress.spent, '0.00');
        assert.deepEqual((await put().expect(200)).body, written.body);
        assert.deepEqual((await post().expect(201)).body, created.body);
        assert.deepEqual((await postOwn().expect(201)).body, ownCreated.body);
        assert.equal(await prisma.ledgerEntry.count({ where: { userId: users[1].id } }), 1);
        assert.equal(await prisma.ledgerEntry.count({ where: { userId: users[0].id } }), 1);
      } finally {
        proxy.fault.enabled = false;
        proxy.fault.client?.destroy();
        await Promise.allSettled([stalled, ...waiters]);
      }
    } finally {
      await app?.close();
      await proxy?.close();
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
}
