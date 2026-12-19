import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';

const migration = '20261130120000_ai_managed_credentials';
const id = () => randomBytes(16).toString('hex');
const model = 'deepseek-v4.1-flash-1017';
const fixtureKeys = Array.from({ length: 5 }, (_, index) => `fixture-managed-key-number-${index + 1}`);
function gate() { let release; const ready = new Promise(resolve => { release = resolve; }); return { ready, release }; }
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_r, reject) => { timer = setTimeout(() => reject(new Error('未进入预期密钥阶段')), 15_000); })]); }
  finally { clearTimeout(timer); }
}
function answer(text = 'OK') {
  return globalThis.Response.json({ model, status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text }] }], usage: { input_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2 } });
}

export async function credentialMigrationChecks({ root, base, instance, check }) {
  await check('托管池带历史升级：逐 DDL 故障、向前恢复、重复迁移及旧账务兼容', async () => {
    const scratch = await mkdtemp(join(base, '.work-credentials-'));
    try {
      const source = join(root, 'prisma/migrations');
      const target = join(scratch, 'migrations');
      await mkdir(target);
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      for (const name of await readdir(source)) if (name === 'migration_lock.toml' || name < migration) {
        await cp(join(source, name), join(target, name), { recursive: true });
      }
      const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
      const statements = sql.split(';').map(value => value.trim()).filter(Boolean);
      assert.equal(statements.length, 3);
      for (let stop = 1; stop <= statements.length; stop++) {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        const config = join(scratch, 'prisma.config.ts');
        const deploy = () => migrate({ root, config, env });
        await rm(join(target, migration), { recursive: true, force: true });
        const baseline = await deploy(); assert.equal(baseline.code, 0, baseline.output);
        await seedLedgerHistory(instance, db);
        const before = await snapshotLedgerHistory(instance, db);
        await mkdir(join(target, migration));
        await writeFile(join(target, migration, 'migration.sql'), statements.slice(0, stop).join(';\n') + ';\nTHIS IS INVALID SQL;');
        await waitForMigrationLocks(instance, db);
        assert.notEqual((await deploy()).code, 0);
        assert.equal((await instance.query(db, "SHOW TABLES WHERE Tables_in_" + db + " LIKE 'ai_credential%' OR Tables_in_" + db + " = 'ai_managed_credentials'")).length, stop);
        await assertFailedHistoryBlocksDeploy(instance, db, deploy);
        await writeFile(join(target, migration, 'migration.sql'), sql);
        const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'resolve',
          '--rolled-back', migration, '--config', config], { cwd: root, env, timeout: 60_000 });
        assert.equal(resolved.code, 0, resolved.output);
        await waitForMigrationLocks(instance, db);
        assert.equal((await deploy()).code, 0);
        assert.equal(await snapshotLedgerHistory(instance, db), before);
        await waitForMigrationLocks(instance, db);
        assert.equal((await deploy()).code, 0);
        assert.equal(await snapshotLedgerHistory(instance, db), before);
        await instance.query(db, "UPDATE users SET enabled=enabled WHERE id IN (SELECT user_id FROM ledger_entries)");
      }
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base));
      assert.ok(basename(scratch).startsWith('.work-credentials-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

export async function credentialChecks({ root, instance, check }) {
  const load = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { AI_CLOCK, AiAuthorizationService } = await load('ai/ai-authorization.service.js');
  const { AI_FETCH } = await load('ai/ai-model-client.js');
  const { AiCredentialService } = await load('ai/ai-credential.service.js');
  const { AiModelCredentials } = await load('ai/ai-model-credentials.js');
  const { AiClassificationService } = await load('ai/ai-classification.service.js');
  const { AiClassificationWorker } = await load('ai/ai-classification.worker.js');
  const { AI_CLASSIFICATION_CLOCK } = await load('ai/ai-classification-input.js');
  const { AiCredentialCrypto, credentialFingerprint } = await load('ai/ai-credential-crypto.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { ENGAGEMENT_CLOCK } = await load('engagement/activity.js');
  const { EngagementWorker } = await load('engagement/engagement.module.js');
  const db = await instance.createDatabase();
  const applied = await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) } });
  assert.equal(applied.code, 0, applied.output);
  await instance.query(db, "UPDATE engagement_control SET started_at='2026-11-01' WHERE id=1");
  const env = { NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db),
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
    AI_MODEL_ENABLED: 'true', AI_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    AI_MODEL_DAILY_BUDGET_YUAN: '100', ENGAGEMENT_ENABLED: 'true', ENGAGEMENT_RESERVATIONS_ENABLED: 'true',
    AI_MODEL_DEFAULT_KEY_1: 'fixture-forbidden-environment-fallback', AI_MODEL_ACTIVE_SLOT: '1',
    AI_CLASSIFICATION_ENABLED: 'true', AI_CLASSIFICATION_ACCEPTING: 'true', LEDGER_MUTATIONS_ENABLED: '1' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const clock = { now: new Date('2026-11-30T04:00:00Z') };
  const apps = [];
  const upstream = { calls: [], respond: async () => answer() };
  const fetcher = (_url, options) => {
    const payload = JSON.parse(options.body);
    const key = options.headers.Authorization.slice(7);
    upstream.calls.push({ key, payload });
    return upstream.respond(payload, key);
  };
  const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async (send = fetcher) => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AI_CLOCK).useValue(() => clock.now)
      .overrideProvider(AI_CLASSIFICATION_CLOCK).useValue(async () => clock.now)
      .overrideProvider(AiClassificationWorker).useValue({})
      .overrideProvider(ENGAGEMENT_CLOCK).useValue(async () => clock.now)
      .overrideProvider(EngagementWorker).useValue({})
      .overrideProvider(AUTH_CONFIG).useValue(auth)
      .overrideProvider(AI_FETCH).useValue(send).compile();
    const app = module.createNestApplication(); apps.push(app); app.useLogger(false); configureApp(app); await app.init(); return app;
  };
  try {
    const first = await open(), peer = await open();
    const prisma = first.get(PrismaService);
    const http = request(first.getHttpServer()), other = request(peer.getHttpServer());
    const responses = [];
    const account = async (name, role = 'user') => {
      const userId = id(), token = randomBytes(32).toString('base64url'), now = new Date();
      await prisma.user.create({ data: { id: userId, account: name, passwordHash: 'fixture', role } });
      await prisma.pointsAccount.create({ data: { userId, balance: 1000n, sequence: 1n, version: 1 } });
      await prisma.pointEntry.create({ data: { id: id(), userId, sequence: 1n, rulesVersion: 'points-v1',
        businessDay: new Date('2026-11-01'), createdAt: clock.now, reason: 'checkin', rewardKey: 'fixture-start', delta: 1000n, balanceAfter: 1000n } });
      await prisma.authSession.create({ data: { id: id(), userId, tokenHash: createHash('sha256').update(token).digest('hex'),
        securityVersion: 0, lastUsedAt: now, expiresAt: new Date(now.getTime() + 86400000) } });
      return { userId, token };
    };
    const admin = await account('credential_admin', 'admin'), secondAdmin = await account('credential_admin_peer', 'admin');
    const user = await account('credential_normal');
    const get = (actor, path = '', target = http) => target.get('/admin/ai-credentials' + path).set('Authorization', `Bearer ${actor.token}`);
    const list = async () => (await get(admin).expect(200)).body.data;
    const change = async (body, actor = admin, key = id(), target = http) => {
      const result = await target.post('/admin/ai-credentials/operations').set('Authorization', `Bearer ${actor.token}`)
        .set('Idempotency-Key', key).send(body);
      responses.push(result.body); return result;
    };
    const mutate = async (action, extra = {}, actor = admin, target = http) =>
      change({ action, revision: (await list()).revision, ...extra }, actor, id(), target);
    const prepare = async (name, target = http) => {
      const actor = await account(name);
      const put = (path, body) => target.put('/ai/' + path).set('Authorization', `Bearer ${actor.token}`).send(body);
      const state = (await target.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
      await put('consent', { revision: state.revision, granted: true }).expect(200);
      const consent = (await target.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
      const foreground = (await put('foreground', { revision: consent.foreground.revision, consentRevision: consent.revision }).expect(200)).body.data;
      const conversation = (await put('conversations/current', { foregroundRevision: foreground.foreground.revision }).expect(200)).body.data.id;
      return { actor, target, conversation };
    };
    const ask = (context, key = id()) => context.target.put(`/ai/conversations/${context.conversation}/operations/${key}`)
      .set('Authorization', `Bearer ${context.actor.token}`).send({ question: '请根据合成账本简短说明本月支出。' });
    const classify = async name => {
      const context = await prepare(name, other);
      for (const direction of ['income', 'expense']) await prisma.category.create({ data: {
        id: id(), userId: context.actor.userId, name: '其他', icon: 'other', direction,
      } });
      await prisma.ledgerEntry.create({ data: { id: id(), userId: context.actor.userId, direction: 'expense',
        amountMinor: 100n, occurredOn: new Date('2026-11-15'), merchant: '合成商户', createdAt: clock.now, updatedAt: clock.now } });
      await other.put('/ai/classification-jobs/' + id()).set('Authorization', `Bearer ${context.actor.token}`)
        .send({ startOn: '2026-11-01', endOn: '2026-11-30', consent: { accepted: true, noticeVersion: 'classification-v1' } }).expect(202);
      return { ...context, job: await prisma.aiClassificationJob.findFirstOrThrow({ where: { userId: context.actor.userId } }) };
    };

    await check('管理员权限、严格输入和空池不读取环境兜底', async () => {
      await http.get('/admin/ai-credentials').expect(401);
      await get(user).expect(403); await get(user, '/audit').expect(403);
      assert.equal((await mutate('add', { key: fixtureKeys[0] }, user)).status, 403);
      assert.equal((await list()).enabledCount, 0);
      assert.equal((await change({ action: 'add', revision: 0, key: fixtureKeys[0], role: 'admin' })).status, 400);
      await get(admin, '?key=forbidden').expect(400);
      await get(admin, '/audit?before=bad').expect(400);
      for (const query of ['page=0', 'page=2&page=1', 'page=1&before=' + id(), 'page=01']) {
        await get(admin, '/audit?' + query).expect(400);
      }
      const actor = await prepare('credential_empty');
      assert.equal((await ask(actor).expect(200)).body.data.reason, 'unavailable');
      assert.equal(upstream.calls.length, 0);
    });

    await check('合成验证计入共享项目预算但不读取账本、不扣用户积分，五把密钥加密生效', async () => {
      const initialEntries = await prisma.pointEntry.count();
      const verified = await mutate('verify', { key: fixtureKeys[0] });
      assert.equal(verified.body.data.state, 'verified');
      assert.equal((await list()).revision, 0);
      for (const key of fixtureKeys) assert.equal((await mutate('add', { key })).body.data.state, 'applied');
      const pool = await list(); assert.equal(pool.enabledCount, 5); assert.equal(pool.revision, 5);
      assert.deepEqual(pool.items.map(row => row.slot), [1, 2, 3, 4, 5]);
      assert.equal(await prisma.pointEntry.count(), initialEntries);
      const calls = await prisma.aiModelCall.findMany();
      assert.equal(calls.length, 6); assert.ok(calls.every(row => row.scope === 'credential_validation' && row.quotePoints === 0n));
      assert.ok(calls.every(row => row.budgetCharge > 0n));
      assert.ok(upstream.calls.every(row => typeof row.payload.input === 'string' && row.payload.store === false && row.payload.max_output_tokens === 32));
      const stored = await prisma.aiManagedCredential.findMany();
      for (const key of fixtureKeys) assert.ok(!JSON.stringify(stored).includes(key));
      assert.equal((await mutate('add', { key: fixtureKeys[0] })).body.data.reason, 'duplicate_credential');
    });

    await check('候选拒绝保留旧配置；并发管理员以池版本裁决并记录失败审计', async () => {
      const before = await list();
      upstream.respond = async () => globalThis.Response.json({ error: { message: 'upstream raw secret must not escape' } }, { status: 401 });
      const failed = await mutate('replace', { slot: 1, key: 'fixture-invalid-candidate' });
      assert.equal(failed.body.data.reason, 'credentials_rejected'); assert.deepEqual(await list(), before);
      const reached = gate(), finish = gate(); let validating = 0;
      upstream.respond = async () => { if (++validating === 2) reached.release(); await finish.ready; return answer(); };
      const body = slot => ({ action: 'replace', slot, key: `fixture-concurrent-replacement-${slot}`, revision: before.revision });
      const a = change(body(1)), b = change(body(2), secondAdmin, id(), other);
      const running = Promise.all([a, b]);
      try { await bounded(reached.ready); } finally { finish.release(); }
      const results = await running;
      assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
      assert.equal((await list()).revision, before.revision + 1);
      assert.equal(await prisma.aiCredentialOperation.count({ where: { reason: 'configuration_conflict' } }), 1);
      upstream.respond = async () => answer();
    });

    await check('分类与问答混合共用五席位，双实例第六路忙且同账号互斥', async () => {
      const classifier = await classify('credential_mixed_classification');
      const actors = [];
      for (let i = 0; i < 5; i++) actors.push(await prepare('credential_mixed_question_' + i, i % 2 ? other : http));
      const { job } = classifier;
      const reached = gate(), classifierReached = gate(), finish = gate(), active = new Set();
      upstream.respond = async (payload, key) => {
        assert.ok(!active.has(key)); active.add(key);
        const data = JSON.parse(payload.input[0].content[0].text);
        if (data.entries) classifierReached.release();
        if (active.size === 5) reached.release();
        await finish.ready; active.delete(key);
        return data.entries ? answer(JSON.stringify(data.entries.map(row => ({ entryIndex: row.entryIndex, categoryIndex: null })))) : answer('合成问答');
      };
      const classification = peer.get(AiClassificationService).runJob(job.id);
      let questions = [];
      try {
        await bounded(classifierReached.ready);
        await ask(classifier).expect(409);
        questions = actors.slice(0, 4).map(actor => ask(actor).expect(200).then(value => value.body.data));
        await bounded(reached.ready);
        assert.equal((await ask(actors[4]).expect(200)).body.data.reason, 'capacity_limit');
      } finally { finish.release(); await classification; await Promise.all(questions); }
      assert.equal((await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: job.id } })).state, 'completed');
      assert.equal((await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId:
        (await prisma.aiClassificationBatch.findFirstOrThrow({ where: { jobId: job.id } })).id } })).scope, 'classification_range');
      assert.equal(active.size, 0);
      upstream.respond = async () => answer();
    });

    await check('分类扫描器无需重启随五把密钥扩容，另一实例第六批直接停止为忙', async () => {
      const contexts = [];
      for (let i = 0; i < 6; i++) contexts.push(await classify('credential_scanner_' + i));
      const reached = gate(), finish = gate(), active = new Set();
      upstream.respond = async (payload, key) => {
        assert.ok(!active.has(key)); active.add(key);
        if (active.size === 5) reached.release();
        const data = JSON.parse(payload.input[0].content[0].text);
        await finish.ready; active.delete(key);
        return answer(JSON.stringify(data.entries.map(row => ({ entryIndex: row.entryIndex, categoryIndex: null }))));
      };
      const executor = first.get(AiClassificationService);
      try {
        await executor.sweep();
        await bounded(reached.ready);
        const sending = await prisma.aiClassificationBatch.findMany({ where: { state: 'sending' } });
        assert.equal(sending.length, 5);
        const queued = await prisma.aiClassificationJob.findFirstOrThrow({ where: { state: 'queued' } });
        await peer.get(AiClassificationService).runJob(queued.id);
        assert.equal((await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: queued.id } })).reason, 'capacity_limit');
      } finally { finish.release(); }
      await bounded((async () => {
        for (let i = 0; i < 300; i++) {
          if (await prisma.aiClassificationJob.count({ where: { id: { in: contexts.map(row => row.job.id) }, state: 'completed' } }) === 5) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('分类扫描器未完成已确认批次');
      })());
      assert.equal(active.size, 0); upstream.respond = async () => answer();
    });

    await check('两个后端、六个账号：五路不同密钥在途，第六路忙，在用停用不打断原快照', async () => {
      const actors = [];
      for (let i = 0; i < 6; i++) actors.push(await prepare('credential_parallel_' + i, i % 2 ? other : http));
      const reached = gate(), finish = gate(), active = new Set();
      const start = upstream.calls.length;
      upstream.respond = async (payload, key) => {
        if (!Array.isArray(payload.input)) return answer();
        assert.ok(!active.has(key), '同一密钥不能重叠调用'); active.add(key);
        if (active.size === 5) reached.release();
        await finish.ready; active.delete(key); return answer('合成账本本月支出0.00元。');
      };
      const running = actors.slice(0, 5).map(actor => ask(actor).expect(200).then(result => result.body.data));
      try {
        await bounded(reached.ready);
        assert.equal(new Set(upstream.calls.slice(start).map(row => row.key)).size, 5);
        const sixth = (await ask(actors[5]).expect(200)).body.data; assert.equal(sixth.reason, 'capacity_limit');
        const oldKey = upstream.calls[start].key;
        const slot = (await prisma.aiManagedCredential.findFirstOrThrow({ where: { fingerprint: credentialFingerprint(oldKey) } })).slot;
        assert.equal((await mutate('disable', { slot })).body.data.state, 'applied');
        assert.equal((await list()).enabledCount, 4);
        assert.equal((await ask(actors[5]).expect(200)).body.data.reason, 'capacity_limit');
      } finally { finish.release(); }
      assert.ok((await Promise.all(running)).every(row => row.status === 'succeeded'));
      upstream.respond = async () => answer('合成账本本月支出0.00元。');
      assert.equal((await ask(actors[5]).expect(200)).body.data.status, 'succeeded');
      const disabled = (await list()).items.find(row => !row.enabled);
      assert.equal((await mutate('enable', { slot: disabled.slot })).body.data.state, 'applied');
      assert.equal((await list()).enabledCount, 5);
    });

    await check('替换在用密钥只影响新分配，原调用与原配置版本收尾', async () => {
      const actor = await prepare('credential_replace_active');
      const reached = gate(), finish = gate(); let oldKey;
      upstream.respond = async (payload, key) => {
        if (!Array.isArray(payload.input)) return answer();
        oldKey = key; reached.release(); await finish.ready; return answer('旧快照成功');
      };
      const operationKey = id(), running = ask(actor, operationKey).expect(200).then(result => result.body.data);
      try {
        await bounded(reached.ready);
        const old = await prisma.aiManagedCredential.findFirstOrThrow({ where: { fingerprint: credentialFingerprint(oldKey) } });
        assert.equal((await mutate('replace', { slot: old.slot, key: 'fixture-replaced-during-flight' })).body.data.state, 'applied');
        const operation = await prisma.aiQuestionOperation.findUniqueOrThrow({ where: {
          conversationId_operationKey: { conversationId: actor.conversation, operationKey },
        } });
        assert.equal(operation.configVersion, old.version);
      } finally { finish.release(); }
      assert.equal((await running).status, 'succeeded'); upstream.respond = async () => answer();
    });

    await check('响应丢失按原键恢复，不重复验证；同键异载荷和其他管理员隔离', async () => {
      const key = id(), revision = (await list()).revision, service = first.get(AiCredentialService);
      const original = service.change.bind(service); let lose = true;
      service.change = async (...args) => { const result = await original(...args); if (lose) { lose = false; throw new ServiceUnavailableException(); } return result; };
      const body = { action: 'replace', revision, slot: 5, key: 'fixture-lost-response-replacement' };
      const count = upstream.calls.length;
      try { assert.equal((await change(body, admin, key)).status, 503); } finally { service.change = original; }
      assert.equal((await get(admin, '/operations/' + key, other).expect(200)).body.data.state, 'applied');
      assert.equal((await get(secondAdmin, '/operations/' + key).expect(200)).body.data, null);
      assert.equal((await change(body, admin, key)).body.data.state, 'applied');
      assert.equal(upstream.calls.length, count + 1);
      assert.equal((await change({ ...body, key: 'fixture-another-payload-key' }, admin, key)).status, 409);
    });

    await check('发送资格提交未知不发送、不接手重发；超时验证保留预算及原键', async () => {
      const body = { action: 'verify', revision: (await list()).revision, key: 'fixture-claim-unknown-key' };
      const key = id(), authService = first.get(AiAuthorizationService), original = authService.write.bind(authService);
      let lose = true;
      authService.write = async (...args) => { const result = await original(...args); if (lose) { lose = false; throw new ServiceUnavailableException(); } return result; };
      const count = upstream.calls.length;
      try { assert.equal((await change(body, admin, key)).status, 503); } finally { authService.write = original; }
      assert.equal(upstream.calls.length, count);
      assert.equal((await change(body, admin, key)).body.data.state, 'validating');
      clock.now = new Date(clock.now.getTime() + 91_000);
      assert.equal((await get(admin, '/operations/' + key).expect(200)).body.data.state, 'unknown');
      assert.equal((await change(body, admin, key)).body.data.state, 'unknown');
      assert.equal(upstream.calls.length, count);
      const fact = await prisma.aiCredentialOperation.findFirstOrThrow({ where: { operationKey: key } });
      const meter = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: fact.id } });
      assert.ok(meter.budgetCharge > 0n); assert.equal(meter.dispatch, 'possible');
    });

    await check('全空池拒绝新发、补入恢复，暂停/预算/主密钥错误不阻塞正常记账', async () => {
      const actor = await prepare('credential_recovery');
      for (const slot of (await list()).items) await mutate('disable', { slot: slot.slot });
      const count = upstream.calls.length;
      assert.equal((await ask(actor).expect(200)).body.data.reason, 'unavailable');
      assert.equal(upstream.calls.length, count);
      assert.equal((await mutate('enable', { slot: 1 })).body.data.state, 'applied');
      assert.equal((await ask(actor).expect(200)).body.data.status, 'succeeded');
      process.env.AI_MODEL_DAILY_BUDGET_YUAN = '0.000001';
      assert.equal((await mutate('verify', { key: 'fixture-budget-rejected-key' })).body.data.reason, 'budget_limit');
      process.env.AI_MODEL_DAILY_BUDGET_YUAN = '100';
      process.env.AI_MODEL_ENABLED = 'false';
      assert.equal((await ask(actor).expect(200)).body.data.reason, 'unavailable');
      process.env.AI_MODEL_ENABLED = 'true';
      const encryptionKey = process.env.AI_CREDENTIAL_ENCRYPTION_KEY;
      process.env.AI_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64url');
      try {
        const sent = upstream.calls.length;
        await ask(actor).expect(503); assert.equal(upstream.calls.length, sent);
        await http.post('/ledger/entries').set('Authorization', `Bearer ${actor.actor.token}`).set('Idempotency-Key', id())
          .send({ direction: 'expense', amount: '1.00', occurredOn: '2026-11-30', note: '隔离恢复合成记录' }).expect(201);
        await http.get('/ledger/entries').set('Authorization', `Bearer ${actor.actor.token}`).expect(200);
      } finally { process.env.AI_CREDENTIAL_ENCRYPTION_KEY = encryptionKey; }
    });

    await check('配置读取权限故障停止新发，环境隔离与审计不泄漏密钥', async () => {
      const runtime = new URL(env.DATABASE_URL), runtimeUser = decodeURIComponent(runtime.username);
      const actor = await prepare('credential_read_failure');
      const count = upstream.calls.length;
      await instance.query(db, `REVOKE SELECT ON \`${db}\`.ai_managed_credentials FROM ?@'%'`, [runtimeUser]);
      try { await ask(actor).expect(503); assert.equal(upstream.calls.length, count); }
      finally { await instance.query(db, `GRANT SELECT ON \`${db}\`.ai_managed_credentials TO ?@'%'`, [runtimeUser]); }
      const audit = (await get(admin, '/audit').expect(200)).body.data;
      assert.ok(audit.items.some(row => row.reason === 'configuration_conflict'));
      assert.ok(audit.items.every(row => row.actorId && row.createdAt && row.action && row.state));
      const numbered = (await get(admin, '/audit?page=1').expect(200)).body.data;
      assert.equal(numbered.total, await prisma.aiCredentialOperation.count({ where: { environment: 'test' } }));
      assert.deepEqual(numbered.items, audit.items.slice(0, 20));
      responses.push(audit, numbered, await list());
      for (const key of fixtureKeys) assert.ok(!JSON.stringify(responses).includes(key));
      process.env.NODE_ENV = 'development';
      try { assert.equal((await first.get(AiModelCredentials).candidates()).length, 0); }
      finally { process.env.NODE_ENV = 'test'; }
      const crypto = first.get(AiCredentialCrypto);
      const stored = await prisma.aiManagedCredential.findFirstOrThrow();
      assert.throws(() => crypto.open(stored.ciphertext, 'development'));
    });

    await check('旧上游密钥不可读取或启用，替换后由当前上游验证并生效', async () => {
      const oldSlot = 40;
      const initial = await list();
      await prisma.aiManagedCredential.create({ data: { environment: 'test', slot: oldSlot, enabled: true,
        version: 'pool-1:40', ciphertext: '旧密文不应解密', fingerprint: credentialFingerprint('legacy-fixture'), verifiedAt: clock.now } });
      const before = await list();
      assert.equal(before.enabledCount, initial.enabledCount);
      assert.deepEqual(before.items.find(item => item.slot === oldSlot), {
        slot: oldSlot, enabled: false, version: 'pool-1:40', verifiedAt: clock.now.toISOString(), requiresReplacement: true,
      });
      const sent = upstream.calls.length;
      const denied = await mutate('enable', { slot: oldSlot });
      assert.equal(denied.body.data.reason, 'credential_provider_changed');
      assert.equal(upstream.calls.length, sent);
      assert.equal(await prisma.aiModelCall.count({ where: { scope: 'credential_validation', credentialLeaseKey: credentialFingerprint('legacy-fixture') } }), 0);
      upstream.respond = async () => answer();
      const replaced = await mutate('replace', { slot: oldSlot, key: 'fixture-huawei-replacement' });
      assert.equal(replaced.body.data.state, 'applied');
      const after = await list();
      assert.equal(after.enabledCount, initial.enabledCount + 1);
      assert.equal(after.items.find(item => item.slot === oldSlot).requiresReplacement, undefined);
      assert.equal(upstream.calls.length, sent + 1);
    });

    if (process.env.CAMPUS_LEDGER_AI_LIVE_KEYS_FILE) {
      await check('真实华为云 MaaS：管理员录入三把密钥、新问答轮换、生效版本和原操作恢复', async () => {
        const raw = JSON.parse(await readFile(process.env.CAMPUS_LEDGER_AI_LIVE_KEYS_FILE, 'utf8'));
        assert.equal(raw.keys?.length, 3, '需要三把受保护测试密钥');
        const liveSlots = [], observed = [];
        const { createHuaweiFetch } = await load('ai/ai-huawei-fetch.js');
        const fetchHuawei = createHuaweiFetch();
        const live = await open((url, options) => { observed.push(createHash('sha256').update(options.headers.Authorization).digest('hex')); return fetchHuawei(url, options); });
        const liveHttp = request(live.getHttpServer());
        for (const slot of (await list()).items) if (slot.enabled) await mutate('disable', { slot: slot.slot });
        for (const key of raw.keys) {
          const result = await mutate('add', { key }, admin, liveHttp);
          assert.equal(result.status, 200); assert.equal(result.body.data.state, 'applied', `真实验证未生效：${result.body.data.reason}`);
          liveSlots.push(result.body.data.slot);
        }
        assert.equal((await list()).enabledCount, 3);
        await prisma.aiModelBudget.update({ where: { environment: 'test' }, data: { lastSlot: 0 } });
        const actor = await prepare('credential_live_question', liveHttp);
        for (const slot of liveSlots) {
          const operationKey = id(), result = (await ask(actor, operationKey).expect(200)).body.data;
          assert.equal(result.status, 'succeeded', `真实问答未成功：${result.reason}`);
          const fact = await prisma.aiQuestionOperation.findUniqueOrThrow({ where: {
            conversationId_operationKey: { conversationId: actor.conversation, operationKey },
          } });
          const stored = await prisma.aiManagedCredential.findUniqueOrThrow({ where: { environment_slot: { environment: 'test', slot } } });
          assert.equal(fact.configVersion, stored.version);
          const recovered = await liveHttp.get(`/ai/conversations/${actor.conversation}/operations/${operationKey}`)
            .set('Authorization', `Bearer ${actor.actor.token}`).expect(200);
          assert.equal(recovered.body.data.status, 'succeeded');
          assert.equal(recovered.body.data.answer.text, result.answer.text);
        }
        assert.equal(observed.length, 6); assert.equal(new Set(observed).size, 3);
        const metadata = JSON.stringify({ pool: await list(), audit: (await get(admin, '/audit').expect(200)).body.data });
        for (const key of raw.keys) assert.ok(!metadata.includes(key), '管理元数据不得包含真实密钥');
        console.log('[ai-credentials-live] verified=3 questions=3 recovered=3; secrets and model text omitted');
      });
    }
  } finally {
    for (const app of apps.reverse()) await app.close();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
