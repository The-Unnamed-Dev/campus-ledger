import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';

const migration = '20261128150000_ai_classification_tasks';
const id = () => randomBytes(16).toString('hex');
const input = { startOn: '2026-11-01', endOn: '2026-11-30', consent: { accepted: true, noticeVersion: 'classification-v1' } };

export async function classificationMigrationChecks({ root, base, instance, check }) {
  await check('分类任务带数据升级、逐DDL失败与恢复、旧列读写和幂等部署', async () => {
    const scratch = await mkdtemp(join(base, '.work-ai-classification-'));
    try {
      const target = join(scratch, 'migrations');
      await mkdir(target);
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      for (const name of await readdir(join(root, 'prisma/migrations'))) {
        if (name === 'migration_lock.toml' || name < migration) await cp(join(root, 'prisma/migrations', name), join(target, name), { recursive: true });
      }
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const config = join(scratch, 'prisma.config.ts');
      const deploy = () => migrate({ root, config, env });
      assert.equal((await deploy()).code, 0);
      const fixture = await seedLedgerHistory(instance, db);
      const ledgerId = id();
      await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,occurred_on,created_at,updated_at)
        VALUES (?,?,1234,'expense','2026-11-01',?,?)`, [ledgerId, fixture.userId, fixture.now, fixture.now]);
      await instance.query(db, 'INSERT INTO points_accounts(user_id,balance,reserved,version,sequence) VALUES (?,50,0,1,1)', [fixture.userId]);
      await instance.query(db, `INSERT INTO point_entries(id,user_id,sequence,reward_key,reason,business_day,rules_version,delta,balance_after,created_at)
        VALUES (?,?,1,'fixture','checkin','2026-11-01','points-v1',50,50,?)`, [id(), fixture.userId, fixture.now]);
      const history = await snapshotLedgerHistory(instance, db);
      const entries = await instance.query(db, 'SELECT * FROM ledger_entries');
      const points = await instance.query(db, 'SELECT * FROM point_entries');
      const source = await readFile(join(root, 'prisma/migrations', migration, 'migration.sql'), 'utf8');
      const statements = source.split(';').filter(sql => sql.trim());
      assert.equal(statements.length, 3);
      const directory = join(target, migration), candidate = join(directory, 'migration.sql');
      await mkdir(directory);
      for (let boundary = 1; boundary <= statements.length; boundary++) {
        await writeFile(candidate, statements.slice(0, boundary).join(';') + ';\nINVALID_CLASSIFICATION_DDL;');
        assert.notEqual((await deploy()).code, 0);
        assert.equal((await instance.query(db, "SHOW TABLES LIKE 'ai_classification_%'")).length, boundary);
        await assertFailedHistoryBlocksDeploy(instance, db, deploy);
        const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
          'migrate', 'resolve', '--rolled-back', migration, '--config', config],
        { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
        assert.equal(resolved.code, 0, resolved.output);
      }
      await writeFile(candidate, source);
      assert.equal((await deploy()).code, 0);
      assert.equal((await deploy()).code, 0);
      assert.equal(await snapshotLedgerHistory(instance, db), history);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), entries);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM point_entries'), points);
      // Old explicit-column SQL remains valid after schema-only deployment.
      await instance.query(db, 'UPDATE ledger_entries SET note=? WHERE id=?', ['旧版列写入', ledgerId]);
      assert.equal((await instance.query(db, 'SELECT note FROM ledger_entries WHERE id=?', [ledgerId]))[0].note, '旧版列写入');
      await instance.query(db, `INSERT INTO ai_classification_jobs
        (id,user_id,operation_key,sequence,fingerprint,start_on,end_on,notice_version,consent_revision,security_version,state,total_count,created_at,updated_at)
        VALUES (?,?,?,1,?,'2026-11-01','2026-11-30','classification-v1',?,0,'queued',1,?,?)`,
      [id(), fixture.userId, id(), 'a'.repeat(64), 'b'.repeat(64), fixture.now, fixture.now]);
      assert.equal((await instance.query(db, 'SELECT COUNT(*) AS n FROM ai_classification_jobs'))[0].n, 1n);
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base));
      assert.ok(basename(scratch).startsWith('.work-ai-classification-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

export async function classificationChecks({ root, instance, check }) {
  const load = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { AiClassificationStore } = await load('ai/ai-classification.store.js');
  const { AiClassificationWorker } = await load('ai/ai-classification.worker.js');
  const { AI_CLASSIFICATION_EXECUTOR_READY } = await load('ai/ai-classification-input.js');
  const { EngagementWorker } = await load('engagement/engagement.module.js');
  const { PointsService } = await load('engagement/points.service.js');
  const { AI_FETCH } = await load('ai/ai-model-client.js');
  const { AiModelCredentials } = await load('ai/ai-model-credentials.js');
  const { AI_CLOCK } = await load('ai/ai-authorization.service.js');
  const db = await instance.createDatabase();
  const migrationEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  assert.equal((await migrate({ root, env: migrationEnv })).code, 0);
  await instance.query(db, "UPDATE engagement_control SET started_at='2026-11-01' WHERE id=1");
  const env = { NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), AI_CLASSIFICATION_ENABLED: 'true',
    AI_MODEL_DAILY_BUDGET_YUAN: '20', AI_MODEL_PROJECT_COST_NANOS: '40,2000,8000',
    LEDGER_MUTATIONS_ENABLED: '1', ENGAGEMENT_ENABLED: 'true', ENGAGEMENT_RESERVATIONS_ENABLED: 'true',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const apps = [];
  let sends = 0;
  const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  async function open(ready = true, aiNow, modelEnabled) {
    let builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(auth)
      .overrideProvider(AI_CLASSIFICATION_EXECUTOR_READY).useValue(ready)
      .overrideProvider(AiModelCredentials).useValue({ enabled: () => true, candidates: () => [{ slot: 1 }], rejected() {} })
      .overrideProvider(AiClassificationWorker).useValue({}).overrideProvider(EngagementWorker).useValue({})
      .overrideProvider(AI_FETCH).useValue(async () => { sends++; throw new Error('unexpected model call'); });
    if (aiNow) builder = builder.overrideProvider(AI_CLOCK).useValue(() => aiNow);
    if (modelEnabled === false) builder = builder.overrideProvider(AiModelCredentials).useValue({ enabled: () => false, candidates: () => [], rejected() {} });
    const module = await builder.compile();
    const app = module.createNestApplication(); apps.push(app); app.useLogger(false); configureApp(app); await app.init(); return app;
  }
  try {
    const app = await open(), peer = await open();
    const client = request(app.getHttpServer()), peerClient = request(peer.getHttpServer());
    const prisma = app.get(PrismaService), store = app.get(AiClassificationStore), peerStore = peer.get(AiClassificationStore);
    async function account(points = 50n) {
      const userId = id(), token = randomBytes(32).toString('base64url'), now = new Date();
      await prisma.user.create({ data: { id: userId, account: `cl_${id().slice(0, 12)}`, passwordHash: 'fixture' } });
      await prisma.authSession.create({ data: { id: id(), userId, tokenHash: createHash('sha256').update(token).digest('hex'), securityVersion: 0,
        lastUsedAt: now, expiresAt: new Date(now.getTime() + 86400000) } });
      await prisma.pointsAccount.create({ data: { userId, balance: points, version: points ? 1 : 0, sequence: points ? 1n : 0n } });
      if (points) await prisma.pointEntry.create({ data: { id: id(), userId, sequence: 1n, reason: 'checkin', rewardKey: 'fixture',
        businessDay: new Date('2026-11-01'), rulesVersion: 'points-v1', delta: points, balanceAfter: points, createdAt: now } });
      for (const direction of ['income', 'expense']) await prisma.category.create({ data: { id: id(), userId, direction, name: '其他', icon: 'other', createdAt: now, updatedAt: now } });
      return { userId, token };
    }
    const put = (actor, key, data = input, target = client) => target.put(`/ai/classification-jobs/${key}`).set('Authorization', `Bearer ${actor.token}`).send(data);
    const get = (actor, key, target = client) => target.get(`/ai/classification-jobs/${key}`).set('Authorization', `Bearer ${actor.token}`);
    const cancel = (actor, key, target = client) => target.post(`/ai/classification-jobs/${key}/cancel`).set('Authorization', `Bearer ${actor.token}`).send({});
    const balance = actor => prisma.pointsAccount.findUniqueOrThrow({ where: { userId: actor.userId } });
    const entry = (actor, occurredOn = '2026-11-15', direction = 'expense') => prisma.ledgerEntry.create({ data: {
      id: id(), userId: actor.userId, direction, amountMinor: 7n, occurredOn: new Date(occurredOn), merchant: '合成商户', note: '不外发的合成备注', createdAt: new Date(), updatedAt: new Date() } });
    async function expire(actor) {
      await prisma.aiClassificationBatch.updateMany({ where: { job: { userId: actor.userId } }, data: { expiresAt: new Date('2026-01-01') } });
    }
    const consent = async (actor, granted) => {
      const current = (await client.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
      return (await client.put('/ai/consent').set('Authorization', `Bearer ${actor.token}`)
        .send({ revision: current.revision, granted }).expect(200)).body.data;
    };
    const runtimeUser = decodeURIComponent(new URL(env.DATABASE_URL).username);
    const grantJobs = (verb, privilege) => instance.query(db, `${verb} ${privilege} ON \`${db}\`.ai_classification_jobs ${verb === 'GRANT' ? 'TO' : 'FROM'} ?@'%'`, [runtimeUser]);
    await check('仅开启问答延续分类授权；明确撤回后再开启不能恢复旧任务（双实例）', async () => {
      for (const initiallyEnabled of [false, true]) for (const withdraw of [false, true]) {
        const actor = await account(), key = id();
        if (initiallyEnabled) await consent(actor, true);
        await entry(actor); await put(actor, key).expect(202);
        const before = await prisma.aiClassificationJob.findUniqueOrThrow({ where: { userId_operationKey: { userId: actor.userId, operationKey: key } } });
        if (withdraw) await consent(actor, false);
        const enabled = await consent(actor, true);
        assert.equal(enabled.granted, true);
        const current = await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: before.id } });
        assert.equal(current.consentRevision === enabled.revision, !withdraw);
        await Promise.all([store.recover(), peerStore.recover()]);
        for (let pass = 0; pass < 4; pass++) await store.recover();
        const result = (await get(actor, key).expect(200)).body.data;
        assert.equal(result.status, withdraw ? 'stopped' : 'queued');
        assert.equal(result.reason, withdraw ? 'authorization_revoked' : null);
        assert.equal((await balance(actor)).reserved, withdraw ? 0n : 50n);
        if (!withdraw) await cancel(actor, key).expect(200);
      }
    });
    await check('授权续接写入权限不足时整体回滚，补授权后原修订可重试', async () => {
      const actor = await account(), key = id(); await entry(actor); await put(actor, key).expect(202);
      const initial = (await client.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
      await grantJobs('REVOKE', 'UPDATE');
      try {
        await client.put('/ai/consent').set('Authorization', `Bearer ${actor.token}`).send({ revision: initial.revision, granted: true }).expect(503);
      } finally { await grantJobs('GRANT', 'UPDATE'); }
      assert.equal(await prisma.aiConsent.findUnique({ where: { userId: actor.userId } }), null);
      const current = await prisma.aiClassificationJob.findUniqueOrThrow({ where: { userId_operationKey: { userId: actor.userId, operationKey: key } } });
      assert.equal(current.consentRevision, initial.revision); assert.equal((await balance(actor)).reserved, 50n);
      const enabled = (await client.put('/ai/consent').set('Authorization', `Bearer ${actor.token}`).send({ revision: initial.revision, granted: true }).expect(200)).body.data;
      assert.equal((await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: current.id } })).consentRevision, enabled.revision);
      await cancel(actor, key).expect(200);
    });
    await check('拒绝非JSON取消与GET请求体时不改变任务和预留，合法空JSON仍可取消', async () => {
      const actor = await account(), key = id(); await entry(actor); await put(actor, key).expect(202);
      for (const contentType of ['text/plain', 'application/octet-stream', 'application/x-www-form-urlencoded']) {
        await client.post(`/ai/classification-jobs/${key}/cancel`).set('Authorization', `Bearer ${actor.token}`)
          .set('Content-Type', contentType).send(contentType === 'application/x-www-form-urlencoded' ? '=' : '{}').expect(400);
        assert.equal((await get(actor, key).expect(200)).body.data.status, 'queued'); assert.equal((await balance(actor)).reserved, 50n);
      }
      const denied = await get(actor, key).send({}).expect(400); assert.equal(denied.body.error.code, 'INVALID_REQUEST');
      await cancel(actor, key).expect(200); assert.equal((await balance(actor)).reserved, 0n);
    });
    await check('分类入口关闭时readyz不代替AI权限冒烟：缺SELECT新问答503，补授权后准入200', async () => {
      const isolated = await open(false, undefined, false), target = request(isolated.getHttpServer()), actor = await account();
      const enabled = await consent(actor, true);
      const foreground = (await target.put('/ai/foreground').set('Authorization', `Bearer ${actor.token}`)
        .send({ revision: enabled.foreground.revision, consentRevision: enabled.revision }).expect(200)).body.data.foreground.revision;
      const conversation = (await target.put('/ai/conversations/current').set('Authorization', `Bearer ${actor.token}`).send({ foregroundRevision: foreground }).expect(200)).body.data.id;
      const operationKey = id();
      const ask = () => target.put(`/ai/conversations/${conversation}/operations/${operationKey}`).set('Authorization', `Bearer ${actor.token}`).send({ question: '合成权限冒烟' });
      await grantJobs('REVOKE', 'SELECT');
      try { await target.get('/readyz').expect(200); await ask().expect(503); }
      finally { await grantJobs('GRANT', 'SELECT'); }
      assert.equal(await prisma.aiQuestionOperation.count({ where: { conversationId: conversation } }), 0);
      const accepted = await ask().expect(200);
      assert.equal(accepted.body.data.reason, 'unavailable'); // Model intentionally disabled: this checks admission, not provider availability.
      assert.equal(await prisma.aiQuestionOperation.count({ where: { conversationId: conversation } }), 1);
    });
    await check('49/50准入、空账零收费、缺其他分类不占用额度', async () => {
      const empty = await account(0n), low = await account(49n), old = await account();
      await prisma.category.deleteMany({ where: { userId: empty.userId } });
      assert.equal((await put(empty, id()).expect(200)).body.data.reason, 'no_entries');
      assert.equal((await balance(empty)).reserved, 0n);
      await entry(low); const denied = await put(low, id()).expect(409); assert.equal(denied.body.error.code, 'POINTS_INSUFFICIENT');
      assert.equal((await balance(low)).reserved, 0n);
      await prisma.category.deleteMany({ where: { userId: old.userId, direction: 'expense' } }); await entry(old);
      assert.equal((await put(old, id()).expect(409)).body.error.code, 'CATEGORY_FALLBACK_REQUIRED');
      assert.equal((await balance(old)).reserved, 0n);
    });
    await check('双实例原键仅受理一次、UUID归一、查询隔离与取消幂等', async () => {
      const actor = await account(), other = await account(), key = id();
      const first = await entry(actor); await entry(actor, '2026-11-01', 'income'); await entry(actor, '2026-11-30');
      await entry(actor, '2026-12-01'); await entry(other);
      const existing = await entry(actor); const category = await prisma.category.findFirstOrThrow({ where: { userId: actor.userId, direction: 'expense' } });
      await prisma.ledgerEntry.update({ where: { id: existing.id }, data: { categoryId: category.id } });
      const uuid = `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}`;
      const results = await Promise.all([put(actor, key).expect(202), put(actor, uuid, input, peerClient).expect(202)]);
      assert.equal(results[0].body.data.totalCount, 3); assert.equal(results[1].body.data.operationId, key);
      assert.equal((await balance(actor)).reserved, 50n);
      assert.equal(await prisma.pointReservation.count({ where: { userId: actor.userId } }), 1);
      await put(actor, key, { ...input, startOn: '2026-11-02' }).expect(409);
      const duplicate = await put(actor, id()).expect(409); assert.equal(duplicate.body.error.details.operationId, key);
      await get(other, key, peerClient).expect(404); await cancel(other, key).expect(404);
      assert.equal((await get(actor, 'latest', peerClient).expect(200)).body.data.operationId, key);
      await entry(actor); assert.equal((await get(actor, key).expect(200)).body.data.remainingCount, 3);
      await prisma.ledgerEntry.update({ where: { id: first.id }, data: { categoryId: category.id, version: { increment: 1 } } });
      assert.equal((await get(actor, key).expect(200)).body.data.remainingCount, 2);
      await Promise.all([cancel(actor, key).expect(200), cancel(actor, key, peerClient).expect(200)]);
      assert.equal((await balance(actor)).reserved, 0n); assert.equal((await balance(actor)).balance, 50n);
      assert.equal((await put(actor, key).expect(200)).body.data.status, 'cancelled');
      await prisma.ledgerEntry.delete({ where: { id: first.id } }); // Target has no FK that blocks ordinary deletion.
    });
    await check('余额足够创建两任务时，双实例不同键竞争仍只受理一个', async () => {
      const actor = await account(200n); await entry(actor);
      const keys = [id(), id()];
      const results = await Promise.all([put(actor, keys[0]), put(actor, keys[1], input, peerClient)]);
      assert.deepEqual(results.map(result => result.status).sort(), [202, 409]);
      assert.equal(results.find(result => result.status === 409).body.error.code, 'REQUEST_IN_PROGRESS');
      assert.equal(await prisma.aiClassificationJob.count({ where: { userId: actor.userId } }), 1);
      assert.equal((await balance(actor)).reserved, 50n);
      await cancel(actor, results.find(result => result.status === 202).body.data.operationId).expect(200);
      assert.equal((await balance(actor)).reserved, 0n);
    });
    await check('释放失败不发布终态、受理写入失败整体回滚', async () => {
      const actor = await account(), key = id(); await entry(actor); await put(actor, key).expect(202);
      const points = app.get(PointsService), release = points.releaseQuestion;
      points.releaseQuestion = async () => { throw new Error('injected release failure'); };
      try { await cancel(actor, key).expect(503); } finally { points.releaseQuestion = release; }
      assert.equal((await get(actor, key).expect(200)).body.data.status, 'queued'); assert.equal((await balance(actor)).reserved, 50n);
      await cancel(actor, key).expect(200);
      const fresh = await account(); await entry(fresh);
      const reserve = points.reserveClassification;
      points.reserveClassification = async (...args) => { await reserve.apply(points, args); throw new Error('injected failure after reservation'); };
      try { await put(fresh, id()).expect(503); } finally { points.reserveClassification = reserve; }
      assert.equal((await balance(fresh)).reserved, 0n); assert.equal(await prisma.pointReservation.count({ where: { userId: fresh.userId } }), 0);
      assert.equal(await prisma.aiClassificationJob.count({ where: { userId: fresh.userId } }), 0);
    });
    await check('提交成功但确认丢失从原键恢复，不重复预留；latest不依赖同毫秒随机ID', async () => {
      const actor = await account(), key = id(); await entry(actor);
      const original = prisma.$transaction;
      prisma.$transaction = async (...args) => {
        const result = await original.apply(prisma, args);
        if (result?.operationId === key && result?.status === 'queued') throw new Error('injected acknowledgement loss after commit');
        return result;
      };
      try { await put(actor, key).expect(503); } finally { prisma.$transaction = original; }
      await put(actor, key, input, peerClient).expect(202);
      assert.equal(await prisma.aiClassificationJob.count({ where: { userId: actor.userId } }), 1);
      assert.equal(await prisma.pointReservation.count({ where: { userId: actor.userId } }), 1);
      assert.equal((await balance(actor)).reserved, 50n);
      await cancel(actor, key).expect(200);
      const empty = await account(0n);
      await put(empty, 'f'.repeat(32)).expect(200); await put(empty, '0'.repeat(32)).expect(200);
      await prisma.aiClassificationJob.updateMany({ where: { userId: empty.userId }, data: { createdAt: new Date('2026-11-28T00:00:00Z') } });
      assert.equal((await get(empty, 'latest').expect(200)).body.data.operationId, '0'.repeat(32));
    });
    await check('复用小禾互斥和恢复时保留其时钟，不提前终结在途问答', async () => {
      const actor = await account(); await entry(actor);
      const aiNow = new Date('2026-11-26T00:00:00Z');
      const session = await prisma.authSession.findFirstOrThrow({ where: { userId: actor.userId } });
      const conversation = await prisma.aiConversation.create({ data: { id: id(), userId: actor.userId, sessionId: session.id,
        foregroundRevision: 'a'.repeat(64), createdAt: aiNow } });
      const question = await prisma.aiQuestionOperation.create({ data: { id: id(), conversationId: conversation.id, operationKey: id(),
        position: 1, question: '合成待处理问答', state: 'preparing', createdAt: aiNow, expiresAt: new Date(aiNow.getTime() + 90000) } });
      const clocked = await open(true, aiNow);
      assert.equal((await put(actor, id(), input, request(clocked.getHttpServer())).expect(409)).body.error.code, 'REQUEST_IN_PROGRESS');
      assert.equal((await prisma.aiQuestionOperation.findUniqueOrThrow({ where: { id: question.id } })).state, 'preparing');
      assert.equal((await balance(actor)).reserved, 0n);
      await prisma.aiQuestionOperation.update({ where: { id: question.id }, data: { state: 'failed', reason: 'deadline' } });
      const expired = await prisma.aiQuestionOperation.create({ data: { id: id(), conversationId: conversation.id, operationKey: id(),
        position: 2, question: '合成已过期问答', state: 'preparing', createdAt: new Date('2026-11-25'), expiresAt: new Date('2026-11-25T00:01:30Z') } });
      const key = id(); await put(actor, key, input, request(clocked.getHttpServer())).expect(202);
      assert.equal((await prisma.aiQuestionOperation.findUniqueOrThrow({ where: { id: expired.id } })).state, 'failed');
      await cancel(actor, key).expect(200);
    });
    await check('重启双实例恢复、过期/未知发送、撤权与安全版本变更释放', async () => {
      for (const reason of ['deadline', 'outcome_unknown', 'authorization_revoked', 'account_changed', 'service_paused']) {
        const actor = await account(), key = id(); await entry(actor); await put(actor, key).expect(202);
        if (['deadline', 'outcome_unknown'].includes(reason)) await expire(actor);
        if (reason === 'outcome_unknown') await prisma.aiClassificationBatch.updateMany({ where: { job: { userId: actor.userId } }, data: { state: 'sending' } });
        if (reason === 'authorization_revoked') {
          const consent = (await client.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
          assert.equal(consent.granted, false);
          await client.put('/ai/consent').set('Authorization', `Bearer ${actor.token}`).send({ revision: consent.revision, granted: false }).expect(200);
        }
        if (reason === 'account_changed') await prisma.user.update({ where: { id: actor.userId }, data: { securityVersion: { increment: 1 } } });
        if (reason === 'service_paused') process.env.AI_CLASSIFICATION_ENABLED = 'false';
        await Promise.all([store.recover(), peerStore.recover()]);
        // Cursor recovery starts a new pass after reaching its end.
        await store.recover(); await peerStore.recover(); await store.recover();
        process.env.AI_CLASSIFICATION_ENABLED = 'true';
        const job = await prisma.aiClassificationJob.findUniqueOrThrow({ where: { userId_operationKey: { userId: actor.userId, operationKey: key } } });
        assert.equal(job.reason, reason); assert.equal((await balance(actor)).reserved, 0n); assert.equal((await balance(actor)).balance, 50n);
      }
    });
    await check('执行器未就绪时环境变量不能绕过；任务底座测试全程零模型调用', async () => {
      const disabled = await open(false), actor = await account(); await entry(actor);
      await put(actor, id(), input, request(disabled.getHttpServer())).expect(503);
      assert.equal((await balance(actor)).reserved, 0n); assert.equal(sends, 0);
    });
  } finally {
    await Promise.all(apps.map(app => app.close()));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
