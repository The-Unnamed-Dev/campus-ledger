import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const input = { startOn: '2026-11-01', endOn: '2026-11-30', consent: { accepted: true, noticeVersion: 'classification-v1' } };
const gate = () => { let release; const ready = new Promise(resolve => { release = resolve; }); return { ready, release }; };
const waitFor = async promise => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('classification test stage timeout')), 10000); })]); }
  finally { clearTimeout(timer); }
};

export async function classificationExecutionChecks({ root, instance, check }) {
  const load = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { AI_CLOCK } = await load('ai/ai-authorization.service.js');
  const { ENGAGEMENT_CLOCK } = await load('engagement/activity.js');
  const { AI_CLASSIFICATION_CLOCK } = await load('ai/ai-classification-input.js');
  const { AiClassificationStore } = await load('ai/ai-classification.store.js');
  const { AiClassificationService } = await load('ai/ai-classification.service.js');
  const { AiClassificationWorker } = await load('ai/ai-classification.worker.js');
  const { AiModelUsageStore } = await load('ai/ai-model-usage.store.js');
  const { AiTokenPricing } = await load('ai/ai-token-pricing.js');
  const { EngagementWorker } = await load('engagement/engagement.module.js');
  const { AI_FETCH } = await load('ai/ai-model-client.js');
  const { AiCredentialCrypto, credentialFingerprint } = await load('ai/ai-credential-crypto.js');
  const { currentCredentialVersion } = await load('ai/ai-model-credentials.js');
  const db = await instance.createDatabase();
  assert.equal((await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) } })).code, 0);
  await instance.query(db, "UPDATE engagement_control SET started_at='2026-11-01' WHERE id=1");
  const clock = { now: new Date('2026-11-29T05:00:00Z') };
  const env = { NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), AI_CLASSIFICATION_ENABLED: 'true', AI_CLASSIFICATION_ACCEPTING: 'true',
    LEDGER_MUTATIONS_ENABLED: '1', ENGAGEMENT_ENABLED: 'true', ENGAGEMENT_RESERVATIONS_ENABLED: 'true',
    AI_MODEL_ENABLED: 'true', AI_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    AI_MODEL_DAILY_BUDGET_YUAN: '100000',
    AI_MODEL_PROJECT_COST_NANOS: '40,2000,8000',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const apps = [], executors = [];
  const upstream = { calls: [], respond: async data => response(data) };
  function response(data, usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 }, text) {
    return globalThis.Response.json({ model: 'deepseek-v4.1-flash-1017', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text',
      text: text ?? JSON.stringify(data.entries.map(entry => ({ entryIndex: entry.entryIndex, categoryIndex: null }))) }] }], ...(usage && { usage }) });
  }
  const auth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const open = async (modelNow = () => clock.now) => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(auth)
      .overrideProvider(AI_CLOCK).useValue(modelNow).overrideProvider(ENGAGEMENT_CLOCK).useValue(async () => clock.now)
      .overrideProvider(AI_CLASSIFICATION_CLOCK).useValue(async () => clock.now)
      .overrideProvider(AiClassificationWorker).useValue({}).overrideProvider(EngagementWorker).useValue({})
      .overrideProvider(AiTokenPricing).useValue({ resolve: () => ({ version: 'classification-test-v1', rates: { cached: 0, uncached: 1000000, output: 0 } }) })
      .overrideProvider(AI_FETCH).useValue(async (_url, options) => {
        const body = JSON.parse(options.body), data = JSON.parse(body.input[0].content[0].text);
        upstream.calls.push({ data, raw: options.body });
        return upstream.respond(data, options.signal);
      }).compile();
    const app = module.createNestApplication(); apps.push(app); app.useLogger(false); configureApp(app); await app.init();
    executors.push(app.get(AiClassificationService)); return app;
  };
  try {
    const app = await open(), peer = await open(), prisma = app.get(PrismaService);
    const crypto = app.get(AiCredentialCrypto), fixtureKey = 'fixture-classification-key-one';
    await prisma.aiCredentialPool.create({ data: { environment: 'test', revision: 1 } });
    await prisma.aiManagedCredential.create({ data: { environment: 'test', slot: 1, ciphertext: crypto.seal(fixtureKey, 'test'),
      fingerprint: credentialFingerprint(fixtureKey), enabled: true, version: currentCredentialVersion(1, 1), verifiedAt: clock.now } });
    const execute = app.get(AiClassificationService), peerExecute = peer.get(AiClassificationService), store = app.get(AiClassificationStore);
    const client = request(app.getHttpServer());
    async function actor(points = 70n, count = 1) {
      const userId = id(), token = randomBytes(32).toString('base64url'), now = new Date();
      await prisma.user.create({ data: { id: userId, account: `c_${id().slice(0, 16)}`, passwordHash: 'fixture' } });
      await prisma.authSession.create({ data: { id: id(), userId, tokenHash: createHash('sha256').update(token).digest('hex'), securityVersion: 0,
        lastUsedAt: now, expiresAt: new Date(now.getTime() + 86400000) } });
      await prisma.pointsAccount.create({ data: { userId, balance: points, version: 1, sequence: 1n } });
      await prisma.pointEntry.create({ data: { id: id(), userId, sequence: 1n, reason: 'checkin', rewardKey: 'fixture',
        businessDay: new Date('2026-11-01'), rulesVersion: 'points-v1', delta: points, balanceAfter: points, createdAt: now } });
      for (const direction of ['income', 'expense']) await prisma.category.create({ data: { id: id(), userId, direction, name: '其他', icon: 'other' } });
      const entries = [];
      for (let i = 0; i < count; i++) entries.push(await prisma.ledgerEntry.create({ data: { id: id(), userId, direction: i % 2 ? 'income' : 'expense', amountMinor: 7n,
        source: i % 2 ? 'manual' : 'wechat', occurredOn: new Date('2026-11-15'), merchant: '合成商户 13800138000', note: '合成备注', createdAt: now, updatedAt: now } }));
      return { userId, token, entries };
    }
    const put = (user, key) => client.put(`/ai/classification-jobs/${key}`).set('Authorization', `Bearer ${user.token}`).send(input).expect(202);
    const view = async user => (await client.get('/ai/classification-jobs/latest').set('Authorization', `Bearer ${user.token}`).expect(200)).body.data;
    const balance = user => prisma.pointsAccount.findUniqueOrThrow({ where: { userId: user.userId } });
    const jobOf = user => prisma.aiClassificationJob.findFirstOrThrow({ where: { userId: user.userId }, orderBy: { sequence: 'desc' } });
    const batchOf = user => prisma.aiClassificationBatch.findFirstOrThrow({ where: { job: { userId: user.userId } }, orderBy: { number: 'desc' } });
    async function start(user) { await put(user, id()); return jobOf(user); }
    async function recover(user) { for (let n = 0; n < 10 && ['queued', 'running'].includes((await jobOf(user)).state); n++) await store.recover(); }
    const api = (user, method, path) => client[method](path).set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', randomBytes(24).toString('base64url'));
    async function afterClaim(job, change) {
      const original = prisma.$transaction.bind(prisma); let changed = false;
      prisma.$transaction = async (fn, options) => {
        const result = await original(fn, options);
        if (!changed && result?.prepared && result.job.id === job.id) { changed = true; await change(result); }
        return result;
      };
      try { await execute.runJob(job.id); assert.equal(changed, true, 'claim boundary was not reached'); }
      finally { prisma.$transaction = original; }
    }
    async function assertNotSent(user, calls) {
      assert.equal(upstream.calls.length, calls);
      const call = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: (await batchOf(user)).id } });
      assert.equal(call.dispatch, 'not_sent'); assert.equal(call.budgetCharge, 0n); assert.ok(call.leaseUntil <= clock.now);
      assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(user)).balance, 70n);
      assert.equal((await view(user)).chargedPoints, '0');
    }
    async function fault(model, method, predicate, work) {
      const original = prisma.$transaction.bind(prisma); let injected = false;
      prisma.$transaction = (fn, options) => original(tx => fn(new Proxy(tx, { get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== model) return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value, { get(delegate, operation) {
          const call = Reflect.get(delegate, operation);
          return typeof call !== 'function' ? call : (...args) => {
            if (!injected && operation === method && predicate(args[0])) { injected = true; throw new Error('synthetic write fault'); }
            return call.apply(delegate, args);
          };
        } });
      } })), options);
      try { await work(); assert.equal(injected, true, `fault was not reached: ${model}.${method}`); }
      finally { prisma.$transaction = original; }
    }
    await check('返修：资格提交后正式API删除目标，原备注不发送且免费完成', async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      await afterClaim(job, () => api(user, 'delete', `/ledger/entries/${user.entries[0].id}`).set('X-Ledger-Version', '1').expect(200));
      await assertNotSent(user, calls);
      const result = await view(user); assert.equal(result.status, 'completed'); assert.equal(result.skippedCount, 1);
      assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.userId } }), 0);
    });
    await check('返修：资格提交后修改内容、日期或手工分类，失效目标均免费跳过', async () => {
      for (const change of ['note', 'range', 'category']) {
        const user = await actor(), job = await start(user), calls = upstream.calls.length;
        const category = await prisma.category.findFirstOrThrow({ where: { userId: user.userId, direction: 'expense' } });
        const patch = change === 'note' ? { note: '已修改的备注' } : change === 'range' ? { occurredOn: '2027-01-01' } : { categoryId: category.id };
        await afterClaim(job, () => api(user, 'patch', `/ledger/entries/${user.entries[0].id}`).send({ version: 1, ...patch }).expect(200));
        await assertNotSent(user, calls);
        assert.equal((await view(user)).skippedCount, 1);
        assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId, source: 'ai_classification' } }), 0);
      }
    });
    await check('首批领取后全部变更：提交跳过时释放原席位和预算，另一实例立即续接', async () => {
      const laggingPeer = await open(() => new Date(clock.now.getTime() - 250));
      const user = await actor(70n, 11), job = await start(user), first = await batchOf(user);
      const calls = upstream.calls.length;
      const original = prisma.$transaction.bind(prisma);
      let previousCall, skippedEntries = [];
      prisma.$transaction = async (fn, options) => {
        const result = await original(fn, options);
        if (!previousCall && (await jobOf(user)).processedCount === 10) {
          previousCall = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: first.id } });
          // Run the peer before the first instance can perform any work after its skip transaction.
          // Its clock still precedes the release timestamp, so exclusion must respect not_sent.
          const peerDb = laggingPeer.get(PrismaService);
          assert.equal(await peerDb.$transaction(tx => laggingPeer.get(AiModelUsageStore).hasLiveCall(tx, user.userId)), false);
          await laggingPeer.get(AiClassificationService).runJob(job.id);
        }
        return result;
      };
      try {
        await afterClaim(job, async dispatch => {
          skippedEntries = dispatch.prepared.entries.map(entry => entry.id);
          assert.equal(skippedEntries.length, 10);
          for (const entryId of skippedEntries) {
            await api(user, 'patch', `/ledger/entries/${entryId}`).send({ version: 1, note: '领取后手工修改' }).expect(200);
          }
        });
      } finally { prisma.$transaction = original; }
      assert.ok(previousCall, 'peer must observe the just-committed first batch');
      assert.equal(previousCall.dispatch, 'not_sent');
      assert.equal(previousCall.budgetCharge, 0n);
      assert.ok(previousCall.leaseUntil <= clock.now);
      assert.equal(upstream.calls.length - calls, 1);
      assert.equal(upstream.calls.at(-1).data.entries.length, 1);
      const result = await view(user);
      assert.equal(result.status, 'completed'); assert.equal(result.reason, 'finished');
      assert.equal(result.processedCount, 11); assert.equal(result.skippedCount, 10); assert.equal(result.succeededCount, 1);
      assert.equal(result.chargedPoints, '10'); assert.equal((await balance(user)).balance, 60n); assert.equal((await balance(user)).reserved, 0n);
      const audits = await prisma.ledgerAudit.findMany({ where: { userId: user.userId, source: 'ai_classification' } });
      assert.equal(audits.length, 1); assert.ok(!skippedEntries.includes(audits[0].entryId));
    });

    await check('返修：资格提交后删除部分目标，重建连续序号且只发送剩余方向及候选', async () => {
      const user = await actor(70n, 2), job = await start(user), calls = upstream.calls.length;
      await afterClaim(job, () => api(user, 'delete', `/ledger/entries/${user.entries[0].id}`).set('X-Ledger-Version', '1').expect(200));
      assert.equal(upstream.calls.length - calls, 1);
      const sent = upstream.calls.at(-1).data;
      assert.deepEqual(sent.entries.map(row => [row.entryIndex, row.direction]), [[1, 'income']]);
      assert.deepEqual(sent.categories.map(row => [row.categoryIndex, row.direction, row.name]), [[1, 'income', '其他']]);
      const result = await view(user); assert.equal(result.succeededCount, 1); assert.equal(result.skippedCount, 1);
      assert.equal(result.chargedPoints, '10'); assert.equal((await balance(user)).balance, 60n); assert.equal((await balance(user)).reserved, 0n);
    });
    await check('返修：重建请求保留初始脱敏集合，失效目标及被剔除方向的分类ID不泄漏', async () => {
      const user = await actor(70n, 2);
      const expense = await prisma.category.findFirstOrThrow({ where: { userId: user.userId, direction: 'expense' } });
      await prisma.ledgerEntry.update({ where: { id: user.entries[1].id }, data: { note: `关联${user.entries[0].id}及${expense.id}` } });
      const job = await start(user), calls = upstream.calls.length;
      await afterClaim(job, () => api(user, 'delete', `/ledger/entries/${user.entries[0].id}`).set('X-Ledger-Version', '1').expect(200));
      assert.equal(upstream.calls.length - calls, 1);
      const sent = upstream.calls.at(-1); assert.equal(sent.data.entries.length, 1);
      assert.ok(!sent.raw.includes(user.entries[0].id), 'removed target identifier escaped redaction');
      assert.ok(!sent.raw.includes(expense.id), 'removed direction category identifier escaped redaction');
      assert.equal((await view(user)).succeededCount, 1); assert.equal((await view(user)).skippedCount, 1);
    });
    await check('返修：缩减超大输入后重建仍遮盖未入本批目标和其方向分类ID', async () => {
      const user = await actor(70n, 2);
      const [retained, excluded] = [...user.entries].sort((a, b) => a.id.localeCompare(b.id));
      const excludedCategory = await prisma.category.findFirstOrThrow({ where: { userId: user.userId, direction: excluded.direction } });
      // Valid schema-sized category names make the full second direction exceed the 512KiB payload cap.
      await prisma.category.createMany({ data: Array.from({ length: 4000 }, (_, index) => ({
        id: id(), userId: user.userId, direction: excluded.direction, name: '甲'.repeat(27) + String(index).padStart(5, '0'), icon: 'other',
      })) });
      await prisma.ledgerEntry.update({ where: { id: retained.id }, data: { note: `关联${excluded.id}及${excludedCategory.id}` } });
      const job = await start(user), calls = upstream.calls.length;
      await afterClaim(job, dispatch => { assert.equal(dispatch.prepared.entries.length, 1); });
      assert.equal(upstream.calls.length - calls, 1); const sent = upstream.calls.at(-1);
      assert.equal(sent.data.entries.length, 1); assert.ok(!sent.raw.includes(excluded.id)); assert.ok(!sent.raw.includes(excludedCategory.id));
      assert.equal((await view(user)).processedCount, 1);
      await client.post(`/ai/classification-jobs/${job.operationKey}/cancel`).set('Authorization', `Bearer ${user.token}`).send({}).expect(200);
    });
    await check('返修：资格提交后候选改名、新增或删除均不发送旧候选且释放预算', async () => {
      for (const change of ['rename', 'add', 'delete']) {
        const user = await actor();
        const category = (await api(user, 'post', '/categories').send({ name: '原候选', direction: 'expense', icon: 'other' }).expect(201)).body.data;
        const job = await start(user), calls = upstream.calls.length;
        await afterClaim(job, () => change === 'rename'
          ? api(user, 'patch', `/categories/${category.id}`).send({ name: '新候选' }).expect(200)
          : change === 'delete' ? api(user, 'delete', `/categories/${category.id}`).expect(200)
            : api(user, 'post', '/categories').send({ name: '新增候选', direction: 'expense', icon: 'other' }).expect(201));
        await assertNotSent(user, calls);
        assert.equal((await view(user)).reason, 'category_unavailable');
        assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.userId, categoryId: { not: null } } }), 0);
      }
    });
    await check('返修：原持有者交付前取消，确认未发送后释放预算和席位', async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      await afterClaim(job, () => client.post(`/ai/classification-jobs/${job.operationKey}/cancel`).set('Authorization', `Bearer ${user.token}`).send({}).expect(200));
      await assertNotSent(user, calls); assert.equal((await view(user)).status, 'cancelled');
    });
    for (const malformed of ['duplicate', 'incomplete']) await check(`返修：${malformed}回复不生成决策、不写账扣分，真实项目成本保留`, async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      upstream.respond = async data => {
        if (malformed === 'duplicate') return response(data, undefined, '[{"entryIndex":1,"categoryIndex":null,"categoryIndex":null}]');
        const body = await response(data).json(); body.output[0].status = 'incomplete'; return globalThis.Response.json(body);
      };
      try { await execute.runJob(job.id); } finally { upstream.respond = async data => response(data); }
      const result = await view(user); assert.equal(result.reason, 'invalid_output'); assert.equal(result.status, 'failed');
      assert.equal(result.chargedPoints, '0'); assert.equal((await balance(user)).balance, 70n); assert.equal((await balance(user)).reserved, 0n);
      assert.equal(upstream.calls.length - calls, 1);
      assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.userId, categoryId: { not: null } } }), 0);
      assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId, source: 'ai_classification' } }), 0);
      const batch = await batchOf(user); assert.equal(batch.decision, null);
      const call = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: batch.id } });
      assert.equal(call.dispatch, 'sent'); assert.equal(call.usageStatus, 'complete'); assert.equal(call.budgetCharge, 200000n);
    });
    await check('返修：同一账目二次分类的批次回执关联各自独立审计ID，重放不重复审计', async () => {
      const user = await actor(), batches = [];
      for (let round = 0; round < 2; round++) {
        const job = await start(user); await execute.runJob(job.id); await peerExecute.runJob(job.id);
        const batch = await prisma.aiClassificationBatch.findFirstOrThrow({ where: { jobId: job.id }, orderBy: { number: 'desc' } }); batches.push(batch);
        assert.equal(batch.settlement.audits.length, 1);
        const link = batch.settlement.audits[0]; assert.equal(link.entryId, user.entries[0].id);
        const audit = await prisma.ledgerAudit.findUniqueOrThrow({ where: { id: link.auditId } });
        assert.equal(audit.userId, user.userId); assert.equal(audit.entryId, link.entryId); assert.equal(audit.source, 'ai_classification');
        if (round === 0) await api(user, 'patch', `/ledger/entries/${user.entries[0].id}`).send({ version: 2, categoryId: null }).expect(200);
      }
      assert.notEqual(batches[0].settlement.audits[0].auditId, batches[1].settlement.audits[0].auditId);
      assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId, source: 'ai_classification' } }), 2);
    });
    await check('返修：单独停受理仍可恢复原键、取消和排空已受理多批任务', async () => {
      const user = await actor(100n, 11), job = await start(user), fresh = await actor(), cancelUser = await actor(), cancelled = await start(cancelUser);
      process.env.AI_CLASSIFICATION_ACCEPTING = 'false';
      try {
        await put(user, job.operationKey);
        await client.put(`/ai/classification-jobs/${id()}`).set('Authorization', `Bearer ${fresh.token}`).send(input).expect(503);
        assert.equal((await balance(fresh)).reserved, 0n); assert.equal(await prisma.aiClassificationJob.count({ where: { userId: fresh.userId } }), 0);
        await client.post(`/ai/classification-jobs/${cancelled.operationKey}/cancel`).set('Authorization', `Bearer ${cancelUser.token}`).send({}).expect(200);
        await execute.runJob(job.id); await peerExecute.runJob(job.id);
        const result = await view(user); assert.equal(result.status, 'completed'); assert.equal(result.succeededCount, 11); assert.equal(result.chargedPoints, '20');
        assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(cancelUser)).reserved, 0n);
        assert.equal((await client.put(`/ai/classification-jobs/${job.operationKey}`).set('Authorization', `Bearer ${user.token}`).send(input).expect(200)).body.data.status, 'completed');
      } finally { process.env.AI_CLASSIFICATION_ACCEPTING = env.AI_CLASSIFICATION_ACCEPTING; }
    });
    await check('模型未就绪拒绝受理且不占积分，普通记账仍可用', async () => {
      const user = await actor(), calls = upstream.calls.length;
      process.env.AI_MODEL_ENABLED = 'false';
      try {
        await client.put(`/ai/classification-jobs/${id()}`).set('Authorization', `Bearer ${user.token}`).send(input).expect(503);
        process.env.AI_MODEL_ENABLED = env.AI_MODEL_ENABLED;
        delete process.env.AI_MODEL_DAILY_BUDGET_YUAN;
        await client.put(`/ai/classification-jobs/${id()}`).set('Authorization', `Bearer ${user.token}`).send(input).expect(503);
        process.env.AI_MODEL_DAILY_BUDGET_YUAN = env.AI_MODEL_DAILY_BUDGET_YUAN;
        process.env.AI_MODEL_PROJECT_COST_NANOS = 'invalid';
        await client.put(`/ai/classification-jobs/${id()}`).set('Authorization', `Bearer ${user.token}`).send(input).expect(503);
        assert.equal((await balance(user)).reserved, 0n); assert.equal(await prisma.aiClassificationJob.count({ where: { userId: user.userId } }), 0);
        const category = await prisma.category.findFirstOrThrow({ where: { userId: user.userId, direction: 'expense' } });
        await client.post('/ledger/entries').set('Authorization', `Bearer ${user.token}`).set('Idempotency-Key', randomBytes(24).toString('base64url'))
          .send({ amount: '0.07', direction: 'expense', occurredOn: '2026-11-15', categoryId: category.id }).expect(201);
        assert.equal(upstream.calls.length, calls);
      } finally {
        process.env.AI_MODEL_ENABLED = env.AI_MODEL_ENABLED;
        process.env.AI_MODEL_DAILY_BUDGET_YUAN = env.AI_MODEL_DAILY_BUDGET_YUAN;
        process.env.AI_MODEL_PROJECT_COST_NANOS = env.AI_MODEL_PROJECT_COST_NANOS;
      }
    });
    await check('100笔、70分、7次调用：后批低于50/30继续，归零保留30笔且无首问奖励', async () => {
      const user = await actor(70n, 100);
      for (const direction of ['expense', 'income']) for (let n = 0; n < 4; n++) await prisma.category.create({ data: { id: id(), userId: user.userId,
        direction, name: `自定义${n} ${direction}`, icon: 'other' } });
      const job = await start(user), calls = upstream.calls.length;
      for (let batch = 0; batch < 10; batch++) await execute.runJob(job.id);
      const result = await view(user);
      assert.equal(result.reason, 'points_exhausted'); assert.equal(result.processedCount, 70); assert.equal(result.succeededCount, 70);
      assert.equal(result.remainingCount, 30); assert.equal(result.chargedPoints, '70'); assert.equal(upstream.calls.length - calls, 7);
      assert.equal((await balance(user)).balance, 0n); assert.equal((await balance(user)).reserved, 0n);
      assert.equal(await prisma.pointEntry.count({ where: { userId: user.userId, reason: 'ai' } }), 0);
      const costs = await prisma.pointEntry.findMany({ where: { userId: user.userId, reason: 'ai_cost' } });
      assert.equal(costs.length, 7); assert.ok(costs.every(row => row.rewardKey.startsWith('ai_classification_cost:')));
      const page = (await client.get('/engagement/points/entries?limit=20').set('Authorization', `Bearer ${user.token}`).expect(200)).body.data;
      assert.ok(page.items.filter(row => row.reason === 'ai_cost').every(row => row.aiPurpose === 'classification'));
      for (const original of user.entries) {
        const entry = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: original.id } });
        for (const field of ['amountMinor', 'direction', 'source', 'occurredOn', 'merchant', 'note', 'createdAt']) assert.deepEqual(entry[field], original[field]);
      }
      assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId, source: 'ai_classification', operation: 'edit' } }), 70);
      assert.ok(upstream.calls.slice(calls).every(call => !/13800138000|amountMinor|occurredOn|userId|categoryId/.test(call.raw)));
      for (const call of upstream.calls.slice(calls)) assert.equal(call.data.categories.length, new Set(call.data.entries.map(row => row.direction)).size * 5);
    });
    await check('双实例同批只发送一次，客户端会话失效不撤销已授权任务', async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      await prisma.authSession.updateMany({ where: { userId: user.userId }, data: { expiresAt: new Date('2020-01-01') } });
      await Promise.all([execute.runJob(job.id), peerExecute.runJob(job.id)]);
      assert.equal(upstream.calls.length - calls, 1); assert.equal((await jobOf(user)).state, 'completed');
    });
    await check('调用前目标全部被修改：免费跳过，无模型调用、无版本覆盖', async () => {
      const user = await actor(50n, 11), job = await start(user), calls = upstream.calls.length;
      await prisma.ledgerEntry.updateMany({ where: { userId: user.userId }, data: { version: { increment: 1 }, note: '手工修改' } });
      await execute.runJob(job.id); await execute.runJob(job.id);
      const result = await view(user); assert.equal(result.status, 'completed'); assert.equal(result.skippedCount, 11);
      assert.equal(result.succeededCount, 0); assert.equal(result.chargedPoints, '0'); assert.equal(upstream.calls.length, calls);
      assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(user)).balance, 50n);
    });
    await check('有效调用后全部手改跳过仍按实际用量结算', async () => {
      const user = await actor(), job = await start(user), entered = gate(), finish = gate();
      upstream.respond = async data => { entered.release(); await finish.ready; return response(data); };
      const pending = execute.runJob(job.id); await waitFor(entered.ready);
      await prisma.ledgerEntry.updateMany({ where: { userId: user.userId }, data: { version: { increment: 1 }, note: '已人工处理' } });
      finish.release(); await pending; upstream.respond = async data => response(data);
      const result = await view(user); assert.equal(result.skippedCount, 1); assert.equal(result.chargedPoints, '10');
      assert.equal((await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: user.entries[0].id } })).note, '已人工处理');
    });
    await check('完整结果缺失/异常用量为零报价，保留未知项目预算', async () => {
      for (const usage of [null, { input_tokens: -1, output_tokens: 0 }]) {
        const user = await actor(), job = await start(user);
        upstream.respond = async data => response(data, usage);
        await execute.runJob(job.id); const result = await view(user);
        assert.equal(result.status, 'completed'); assert.equal(result.chargedPoints, '0'); assert.equal((await balance(user)).balance, 70n);
        const call = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: (await batchOf(user)).id } });
        assert.ok(call.budgetCharge > 0n); assert.equal(call.quotePoints, 0n);
      }
      upstream.respond = async data => response(data);
    });
    await check('报价超过可用余额时平台承担差额，跨业务日仍归属原预留日', async () => {
      clock.now = new Date('2026-12-01T15:59:55Z');
      const user = await actor(70n), job = await start(user);
      upstream.respond = async data => {
        clock.now = new Date('2026-12-01T16:00:05Z');
        return response(data, { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 });
      };
      await execute.runJob(job.id); upstream.respond = async data => response(data);
      const result = await view(user), batch = await batchOf(user);
      assert.equal(result.status, 'completed'); assert.equal(result.chargedPoints, '70'); assert.equal((await balance(user)).balance, 0n);
      assert.equal(batch.settlement.quoted, '100'); assert.equal(batch.settlement.covered, '30');
      assert.equal((await prisma.pointEntry.findFirstOrThrow({ where: { userId: user.userId, reason: 'ai_cost' } })).businessDay.toISOString().slice(0, 10), '2026-12-01');
    });
    await check('非法输出整批失败不写账不扣分，真实调用成本仍记录', async () => {
      for (const text of ['[]', 'not json', '[{"entryIndex":1,"categoryIndex":999}]']) {
        const user = await actor(), job = await start(user); upstream.respond = async data => response(data, undefined, text);
        await execute.runJob(job.id); const result = await view(user);
        assert.equal(result.reason, 'invalid_output'); assert.equal(result.succeededCount, 0); assert.equal(result.chargedPoints, '0');
        assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(user)).balance, 70n);
        assert.equal((await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: user.entries[0].id } })).categoryId, null);
        assert.equal((await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: (await batchOf(user)).id } })).dispatch, 'sent');
      }
      upstream.respond = async data => response(data);
    });
    await check('模型等待期间删除/移出范围不恢复账目，迟到结果不写入或扣分', async () => {
      for (const change of ['delete', 'range', 'late']) {
        const user = await actor(), job = await start(user), entered = gate(), finish = gate();
        upstream.respond = async data => { entered.release(); await finish.ready; return response(data); };
        const pending = execute.runJob(job.id); await waitFor(entered.ready);
        if (change === 'delete') await prisma.ledgerEntry.delete({ where: { id: user.entries[0].id } });
        if (change === 'range') await prisma.ledgerEntry.update({ where: { id: user.entries[0].id }, data: { occurredOn: new Date('2027-01-01'), version: { increment: 1 } } });
        if (change === 'late') clock.now = new Date(clock.now.getTime() + 91000);
        finish.release(); await pending;
        const result = await view(user);
        if (change === 'late') { assert.equal(result.reason, 'outcome_unknown'); assert.equal(result.chargedPoints, '0'); }
        else { assert.equal(result.skippedCount, 1); assert.equal(result.chargedPoints, '10'); }
        if (change === 'delete') assert.equal(await prisma.ledgerEntry.findUnique({ where: { id: user.entries[0].id } }), null);
      }
      upstream.respond = async data => response(data);
    });
    await check('模型在途时只开启问答仍可分类，明确撤回再开启不能恢复旧分类', async () => {
      for (const withdraw of [false, true]) {
        const user = await actor(), job = await start(user), entered = gate(), finish = gate();
        const calls = upstream.calls.length;
        upstream.respond = async data => { entered.release(); await finish.ready; return response(data); };
        const pending = execute.runJob(job.id); await waitFor(entered.ready);
        const set = async granted => {
          const state = (await client.get('/ai/consent').set('Authorization', `Bearer ${user.token}`).expect(200)).body.data;
          return client.put('/ai/consent').set('Authorization', `Bearer ${user.token}`).send({ revision: state.revision, granted }).expect(200);
        };
        try { if (withdraw) await set(false); await set(true); }
        finally { finish.release(); }
        await pending;
        const result = await view(user);
        assert.equal(result.status, withdraw ? 'stopped' : 'completed');
        assert.equal(result.reason, withdraw ? 'authorization_revoked' : 'finished');
        assert.equal(result.chargedPoints, withdraw ? '0' : '10'); assert.equal(upstream.calls.length - calls, 1);
        assert.equal((await balance(user)).reserved, 0n);
      }
      upstream.respond = async data => response(data);
    });
    await check('模型等待期间分类改名、撤权、账号停用和取消均阻止落账与扣分', async () => {
      for (const change of ['category', 'consent', 'account', 'cancel']) {
        const user = await actor(), job = await start(user), entered = gate(), finish = gate();
        upstream.respond = async data => { entered.release(); await finish.ready; return response(data); };
        const pending = execute.runJob(job.id); await waitFor(entered.ready);
        if (change === 'category') await prisma.category.updateMany({ where: { userId: user.userId, direction: 'expense' }, data: { name: '改名' } });
        if (change === 'consent') await prisma.aiConsent.upsert({ where: { userId: user.userId }, create: { userId: user.userId, revision: id().repeat(2), granted: false, updatedAt: clock.now }, update: { revision: id().repeat(2), updatedAt: clock.now } });
        if (change === 'account') await prisma.user.update({ where: { id: user.userId }, data: { enabled: false } });
        if (change === 'cancel') await client.post(`/ai/classification-jobs/${job.operationKey}/cancel`).set('Authorization', `Bearer ${user.token}`).send({}).expect(200);
        finish.release(); await pending;
        assert.equal((await balance(user)).balance, 70n); assert.equal((await balance(user)).reserved, 0n);
        assert.equal((await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: user.entries[0].id } })).categoryId, null);
        assert.ok(['category_unavailable', 'authorization_revoked', 'account_changed', 'user_cancelled'].includes((await jobOf(user)).reason));
      }
      upstream.respond = async data => response(data);
    });
    await check('每个批次写入点故障整体回滚，持久决策可本地重试且不重发模型', async () => {
      const cases = [
        ['ledgerEntry', 'updateMany', () => true], ['ledgerAudit', 'create', () => true],
        ['aiClassificationTarget', 'update', () => true], ['pointEntry', 'create', () => true],
        ['pointsAccount', 'update', arg => 'balance' in arg.data], ['pointReservation', 'update', arg => arg.data.state === 'settled'],
        ['aiClassificationBatch', 'update', arg => arg.data.state === 'committed'], ['aiClassificationJob', 'update', arg => !!arg.data.processedCount],
        ['aiClassificationBatch', 'create', () => true],
      ];
      for (const [model, method, predicate] of cases) {
        const user = await actor(70n, 11), job = await start(user), calls = upstream.calls.length;
        await fault(model, method, predicate, async () => { await assert.rejects(execute.runJob(job.id)); });
        assert.equal((await batchOf(user)).state, 'ready'); assert.equal((await balance(user)).balance, 70n); assert.equal((await balance(user)).reserved, 50n);
        assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.userId, categoryId: { not: null } } }), 0);
        assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId } }), 0); assert.equal((await jobOf(user)).processedCount, 0);
        await peerExecute.runJob(job.id); assert.equal(upstream.calls.length - calls, 1); assert.equal((await jobOf(user)).processedCount, 10);
        await client.post(`/ai/classification-jobs/${job.operationKey}/cancel`).set('Authorization', `Bearer ${user.token}`).send({}).expect(200);
      }
    });
    await check('决策/结算提交成功但确认丢失：另一实例恢复原回执，不重发、不重扣', async () => {
      for (const stage of ['ready', 'committed']) {
        const user = await actor(), job = await start(user), calls = upstream.calls.length;
        const original = prisma.$transaction.bind(prisma); let injected = false;
        prisma.$transaction = async (fn, options) => {
          let touched = false;
          const result = await original(tx => fn(new Proxy(tx, { get(target, property) {
            const value = Reflect.get(target, property);
            if (property !== 'aiClassificationBatch') return typeof value === 'function' ? value.bind(target) : value;
            return new Proxy(value, { get(delegate, operation) {
              const call = Reflect.get(delegate, operation);
              return typeof call !== 'function' ? call : (...args) => {
                if (operation === 'update' && args[0].data.state === stage) touched = true;
                return call.apply(delegate, args);
              };
            } });
          } })), options);
          if (!injected && touched) { injected = true; throw new Error('synthetic local commit ack lost'); }
          return result;
        };
        try { await assert.rejects(execute.runJob(job.id)); } finally { prisma.$transaction = original; }
        assert.equal(injected, true);
        await peerExecute.runJob(job.id);
        assert.equal((await jobOf(user)).state, 'completed'); assert.equal((await balance(user)).balance, 60n);
        assert.equal(upstream.calls.length - calls, 1);
        assert.equal(await prisma.pointEntry.count({ where: { userId: user.userId, reason: 'ai_cost' } }), 1);
        assert.equal(await prisma.ledgerAudit.count({ where: { userId: user.userId, source: 'ai_classification' } }), 1);
      }
    });
    await check('发送资格确认丢失不调用模型，重启到期只终结未知且保留预算', async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      const original = prisma.$transaction.bind(prisma); let injected = false;
      prisma.$transaction = async (fn, options) => {
        const result = await original(fn, options);
        if (!injected && result?.prepared) { injected = true; throw new Error('synthetic claim ack lost'); }
        return result;
      };
      try { await assert.rejects(execute.runJob(job.id)); } finally { prisma.$transaction = original; }
      assert.equal(injected, true); await peerExecute.runJob(job.id); assert.equal(upstream.calls.length, calls);
      assert.equal((await batchOf(user)).state, 'sending');
      clock.now = new Date(clock.now.getTime() + 121000); await recover(user);
      assert.equal((await jobOf(user)).reason, 'outcome_unknown'); assert.equal((await balance(user)).reserved, 0n);
      assert.ok((await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: (await batchOf(user)).id } })).budgetCharge > 0n);
    });
    await check('失效代际持有者不得发送，未知调用仍被账号在途查询识别', async () => {
      const user = await actor(), job = await start(user), calls = upstream.calls.length;
      const original = prisma.$transaction.bind(prisma); let changed = false;
      prisma.$transaction = async (fn, options) => {
        const result = await original(fn, options);
        if (!changed && result?.prepared) { changed = true; await peer.get(PrismaService).aiClassificationBatch.update({ where: { id: result.batch.id }, data: { ownerToken: id(), generation: { increment: 1 } } }); }
        return result;
      };
      try { await execute.runJob(job.id); } finally { prisma.$transaction = original; }
      assert.equal(upstream.calls.length, calls);
      const call = await prisma.aiModelCall.findUniqueOrThrow({ where: { operationId: (await batchOf(user)).id } });
      assert.equal(call.dispatch, 'possible'); assert.ok(call.leaseUntil > clock.now); assert.ok(call.budgetCharge > 0n);
      // Cancellation cannot erase the still-possible dispatch or make the old generation's facts disappear.
      await client.post(`/ai/classification-jobs/${job.operationKey}/cancel`).set('Authorization', `Bearer ${user.token}`).send({}).expect(200);
      assert.equal((await jobOf(user)).state, 'cancelled');
      assert.equal(await original(tx => app.get(AiModelUsageStore).hasLiveCall(tx, user.userId)), true);
      clock.now = new Date(clock.now.getTime() + 121000); await recover(user);
    });
    await check('预算/席位不足和发送失败不写账，全部释放用户预留', async () => {
      for (const condition of ['budget', 'capacity', 'network', 'provider']) {
        const user = await actor(), job = await start(user), calls = upstream.calls.length;
        if (condition === 'budget') process.env.AI_MODEL_DAILY_BUDGET_YUAN = '0.000000001';
        if (condition === 'capacity') await prisma.aiModelCall.create({ data: { operationId: id(), environment: 'test', model: 'fixture', provider: 'fixture', scope: 'current_year',
          budgetDay: clock.now.toISOString().slice(0, 10), slot: 1, credentialLeaseKey: 'f'.repeat(64), claimedAt: clock.now,
          leaseUntil: new Date(clock.now.getTime() + 90000), priceVersion: 'fixture', quoteCached: 0, quoteUncached: 0, quoteOutput: 0,
          costCached: 0, costUncached: 0, costOutput: 0, budgetCharge: 0n, dispatch: 'possible' } });
        if (condition === 'network') upstream.respond = async () => { throw new Error('synthetic network lost'); };
        if (condition === 'provider') upstream.respond = async () => globalThis.Response.json({}, { status: 429 });
        await execute.runJob(job.id);
        assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(user)).balance, 70n);
        assert.equal((await jobOf(user)).reason, { budget: 'budget_limit', capacity: 'capacity_limit', network: 'outcome_unknown', provider: 'provider_limit' }[condition]);
        assert.equal(upstream.calls.length - calls, ['budget', 'capacity'].includes(condition) ? 0 : 1);
        process.env.AI_MODEL_DAILY_BUDGET_YUAN = env.AI_MODEL_DAILY_BUDGET_YUAN; upstream.respond = async data => response(data);
        clock.now = new Date(clock.now.getTime() + 121000);
      }
    });
    await check('恢复超过50个任务：有毒首项与持续新任务不饿死原有过期任务', async () => {
      for (let i = 0; i < 3; i++) await store.recover();
      const users = [];
      for (let i = 0; i < 52; i++) { const user = await actor(50n); await start(user); users.push(user); }
      clock.now = new Date(clock.now.getTime() + 121000);
      const jobs = await prisma.aiClassificationJob.findMany({ where: { userId: { in: users.map(user => user.userId) } }, orderBy: { id: 'asc' } });
      const poison = jobs[0].userId, original = prisma.$transaction.bind(prisma);
      prisma.$transaction = (fn, options) => original(tx => fn(new Proxy(tx, { get(target, property) {
        const value = Reflect.get(target, property);
        if (property === '$queryRaw') return (...args) => {
          if (args.includes(poison)) throw new Error('synthetic poison account');
          return value.apply(target, args);
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } })), options);
      try {
        await store.recover();
        clock.now = new Date(clock.now.getTime() + 1);
        const newcomer = await actor(50n); await start(newcomer);
        await store.recover();
        assert.equal((await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: jobs.at(-1).id } })).state, 'failed');
        assert.equal((await jobOf(newcomer)).state, 'queued');
        assert.equal((await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: jobs[0].id } })).state, 'queued');
      } finally { prisma.$transaction = original; }
      clock.now = new Date(clock.now.getTime() + 121000);
      for (let i = 0; i < 5; i++) await store.recover();
      assert.equal(await prisma.aiClassificationJob.count({ where: { userId: { in: users.map(user => user.userId) }, state: { in: ['queued', 'running'] } } }), 0);
    });
    await check('真实定时worker在无人查询时完成任务并释放预留', async () => {
      const user = await actor(), job = await start(user);
      const worker = new AiClassificationWorker(peer.get(AiClassificationStore), peerExecute);
      worker.onModuleInit();
      try {
        await waitFor((async () => {
          for (;;) {
            const current = await prisma.aiClassificationJob.findUniqueOrThrow({ where: { id: job.id } });
            if (current.state === 'completed') return;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        })());
        assert.equal((await balance(user)).reserved, 0n); assert.equal((await balance(user)).balance, 60n);
      } finally { await worker.onModuleDestroy(); }
    });
  } finally {
    await Promise.all(executors.map(executor => executor.shutdown()));
    await Promise.all(apps.map(app => app.close()));
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
