
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const fixtureKeys = ['fixture-model-key-first', 'fixture-model-key-second', 'fixture-model-key-third'];
const keyNames = fixtureKeys.map((_, index) => `AI_MODEL_DEFAULT_KEY_${index + 1}`);
const model = 'deepseek-v4.1-flash-1017';
const id = () => randomBytes(16).toString('hex');

function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { ready, release };
}

async function waitFor(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('未进入预期问答阶段')), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

function answer(text = '本月在青禾便利店支出18.00元。') {
  return globalThis.Response.json({
    model, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 319, input_tokens_details: { cached_tokens: 128 }, output_tokens: 27 },
  });
}

function streamReply(text, usage, reasoning) {
  const item = { id: 'frame-item', type: 'message', role: 'assistant' };
  const events = [{ type: 'response.created', response: { model } }];
  if (text) events.push({ type: 'response.output_item.added', item },
    { type: 'response.output_text.delta', item_id: item.id, delta: text });
  if (reasoning) events.push({ type: 'response.reasoning_text.delta', delta: reasoning });
  events.push({ type: 'response.completed', response: { model, status: text ? 'completed' : 'incomplete', usage,
    output: text ? [{ ...item, content: [{ type: 'output_text', text }] }] : [{ type: 'reasoning' }],
    ...(text ? {} : { incomplete_details: { reason: 'max_output_tokens' } }) } });
  return new globalThis.Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

function decodeEvents(wire) {
  return wire.trim().split('\n\n').map(frame => {
    const [event, data] = frame.split('\n');
    return { name: event.slice(7), payload: JSON.parse(data.slice(6)) };
  });
}

export async function aiConversationChecks({ root, instance, check }) {
  const load = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await load('app.module.js');
  const { configureApp } = await load('bootstrap.js');
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { AI_CLOCK } = await load('ai/ai-authorization.service.js');
  const { AiLedgerInputService } = await load('ai/ai-ledger-input.service.js');
  const { AI_FETCH } = await load('ai/ai-model-client.js');
  const { AiConversationStore } = await load('ai/ai-conversation.store.js');
  const { AiModelUsageStore } = await load('ai/ai-model-usage.store.js');
  const { AiModelCredentials } = await load('ai/ai-model-credentials.js');
  const { AiTokenPricing } = await load('ai/ai-token-pricing.js');
  const { AUTH_CONFIG } = await load('auth/auth-config.js');
  const { ENGAGEMENT_CLOCK } = await load('engagement/activity.js');
  const { EngagementWorker } = await load('engagement/engagement.module.js');
  const pointsAuth = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const clock = { now: new Date('2026-11-26T05:00:00.000Z') };
  const apps = [];
  const db = await instance.createDatabase();
  const migrationEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  for (const name of keyNames) delete migrationEnv[name];
  const applied = await migrate({ root, env: migrationEnv });
  assert.equal(applied.code, 0, applied.output);
  await instance.query(db, "UPDATE engagement_control SET started_at = '2026-11-01 00:00:00' WHERE id = 1");
  const env = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db),
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
    AI_MODEL_ENABLED: 'true', AI_MODEL_ACTIVE_SLOT: '1', AI_MODEL_CONFIG_VERSION: 'isolated-v1',
    AI_MODEL_DAILY_BUDGET_YUAN: '20', ENGAGEMENT_ENABLED: 'true', ENGAGEMENT_RESERVATIONS_ENABLED: 'true',
    ...Object.fromEntries(keyNames.map((key, index) => [key, fixtureKeys[index]])),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const runLive = process.env.CAMPUS_LEDGER_AI_LIVE === '1';
  Object.assign(process.env, env);

  const upstream = { requests: [], respond: async () => answer() };
  const stub = (_url, options) => {
    const data = JSON.parse(options.body);
    upstream.requests.push({
      slot: fixtureKeys.findIndex(key => options.headers.Authorization === `Bearer ${key}`) + 1,
      input: JSON.parse(data.input[0].content[0].text),
      raw: options.body,
    });
    return upstream.respond(options.signal);
  };

  const open = async (fetcher = stub) => {
    // Historical question/settlement regressions deliberately inject their original three-slot
    // test fixture. Production uses only ManagedAiModelCredentials; ai-credentials.mjs exercises
    // that real provider, administrator mutations, five seats, and real-model rotation.
    const fixtures = {
      enabled: () => process.env.AI_MODEL_ENABLED === 'true',
      candidates: () => {
        const active = process.env.AI_MODEL_ACTIVE_SLOT;
        const seen = new Set();
        return keyNames.flatMap((name, index) => {
          const key = process.env[name], slot = index + 1;
          if (!key || seen.has(key) || (active !== undefined && active !== String(slot))) return [];
          seen.add(key);
          return [{ provider: 'huawei-maas', model, slot, key, version: `${process.env.AI_MODEL_CONFIG_VERSION}:${slot}` }];
        });
      },
      rejected: () => {},
    };
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AiModelCredentials).useValue(fixtures)
      .overrideProvider(AI_CLOCK).useValue(() => clock.now)
      .overrideProvider(ENGAGEMENT_CLOCK).useValue(async () => clock.now)
      .overrideProvider(EngagementWorker).useValue({})
      .overrideProvider(AUTH_CONFIG).useValue(pointsAuth)
      .overrideProvider(AI_FETCH).useValue(fetcher).compile();
    const app = module.createNestApplication();
    apps.push(app);
    app.useLogger(false);
    configureApp(app);
    await app.init();
    return app;
  };

  try {
    const app = await open();
    const peer = await open();
    const prisma = peer.get(PrismaService);
    const usageStore = peer.get(AiModelUsageStore);
    let client = request(app.getHttpServer());
    const peerClient = request(peer.getHttpServer());

    async function account(name, userId = id(), points = 1000n) {
      if (name) {
        await prisma.user.create({ data: { id: userId, account: name, passwordHash: 'fixture' } });
        await prisma.pointsAccount.create({ data: { userId, balance: points, sequence: 1n, version: 1 } });
        await prisma.pointEntry.create({ data: { id: id(), userId, sequence: 1n, rulesVersion: 'points-v1',
          businessDay: new Date('2026-11-01'), createdAt: clock.now, reason: 'checkin', rewardKey: 'fixture-start',
          delta: points, balanceAfter: points } });
      }
      const token = randomBytes(32).toString('base64url');
      const now = new Date();
      await prisma.authSession.create({ data: {
        id: id(), userId, securityVersion: 0, tokenHash: createHash('sha256').update(token).digest('hex'),
        lastUsedAt: now, expiresAt: new Date(now.getTime() + 86400000),
      } });
      return { token, userId };
    }

    const owner = await account('ai_question_owner');
    const otherLogin = await account(null, owner.userId);
    const other = await account('ai_question_other');
    const balance = async actor => (await client.get('/engagement/summary')
      .set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data.account;
    const get = (actor, path, target = client) => target.get(`/ai/${path}`).set('Authorization', `Bearer ${actor.token}`);
    const put = (actor, path, body, target = client) => target.put(`/ai/${path}`).set('Authorization', `Bearer ${actor.token}`).send(body);
    const questionPath = (conversation, key) => `conversations/${conversation}/operations/${key}`;
    const ask = (actor, conversation, key, question, target = client) =>
      put(actor, questionPath(conversation, key), { question }, target);
    const op = (actor, conversation, key, target = client) => get(actor, questionPath(conversation, key), target);
    const cancel = (actor, conversation, key, target = peerClient) => put(actor, `${questionPath(conversation, key)}/cancel`, {}, target);

    const setConsent = async (actor, granted, target = client) => {
      const state = (await get(actor, 'consent', target).expect(200)).body.data;
      return (await put(actor, 'consent', { revision: state.revision, granted }, target).expect(200)).body.data;
    };
    const foreground = async (actor, target = client) => {
      const state = (await get(actor, 'consent', target).expect(200)).body.data;
      return (await put(actor, 'foreground', {
        revision: state.foreground.revision, consentRevision: state.revision,
      }, target).expect(200)).body.data.foreground.revision;
    };
    const openConversation = async (actor, revision, target = client) =>
      (await put(actor, 'conversations/current', { foregroundRevision: revision }, target).expect(200)).body.data.id;

    let conversation, firstKey, ownerRevision;
    await check('问答新会话和原操作隔离，双实例重复只发一次并恢复持久答复', async () => {
      const testBearer = 'fixture-bearer-not-a-real-credential';
      await client.get('/ai/conversations').expect(401);
      const initial = (await get(owner, 'consent').expect(200)).body.data;
      await put(owner, 'conversations/current', { foregroundRevision: initial.foreground.revision }).expect(403);
      await setConsent(owner, true);
      ownerRevision = await foreground(owner);
      conversation = await openConversation(owner, ownerRevision);
      assert.equal(await openConversation(owner, ownerRevision, peerClient), conversation);
      await get(other, `conversations/${conversation}/operations`, peerClient).expect(404);
      await ask(otherLogin, conversation, id(), '篡改会话', peerClient).expect(404);
      const invalidRange = await put(owner, questionPath(conversation, id()), {
        question: '本月共花了多少？', dateRange: { startOn: '2026-11-10', endOn: '2026-11-02' },
      }).expect(400);
      assert.equal(invalidRange.body.error.code, 'VALIDATION_ERROR');
      assert.equal(invalidRange.body.error.message, '小禾问答请求参数无效');

      for (const [actor, merchant, amountMinor] of [[owner, '青禾便利店', 1800n], [other, '他人的测试商户', 39900n]]) {
        await prisma.ledgerEntry.create({ data: {
          id: id(), userId: actor.userId, direction: 'expense', occurredOn: new Date('2026-11-03'),
          amountMinor, merchant, note: `付款人：测试名字，Authorization: Bearer ${testBearer}，买牛奶`,
          createdAt: clock.now, updatedAt: clock.now,
        } });
      }

      firstKey = id();
      const started = gate(), network = gate();
      upstream.respond = async () => { started.release(); await network.ready; return answer(); };
      const first = ask(owner, conversation, firstKey, '本月共花了多少？').expect(200).then(result => result.body.data);
      try {
        await waitFor(started.ready);
        assert.equal((await ask(owner, conversation, firstKey, '本月共花了多少？', peerClient).expect(200)).body.data.status, 'pending');
        await ask(owner, conversation, firstKey, '变更问题', peerClient).expect(409);
        await ask(owner, conversation, id(), '并行新问题', peerClient).expect(409);
        await op(other, conversation, firstKey, peerClient).expect(404);
        await op(otherLogin, conversation, firstKey, peerClient).expect(404);
        assert.equal(upstream.requests.length, 1);
        assert.equal(upstream.requests[0].slot, 1);
        assert.equal(upstream.requests[0].input.ledger.entries[0].note,
          '付款人：[已遮盖]，Authorization: Bearer [已遮盖]，买牛奶');
        assert.ok(!upstream.requests[0].raw.includes(testBearer));
        assert.equal(upstream.requests[0].input.ledger.entries[0].amount, '18.00');
        assert.ok(!upstream.requests[0].raw.includes(owner.userId));
        assert.ok(!upstream.requests[0].raw.includes('他人的测试商户'));
        assert.ok(!upstream.requests[0].raw.includes('测试名字'));
        process.env.AI_MODEL_ACTIVE_SLOT = '2';
        assert.equal(upstream.requests[0].slot, 1);
      } finally { network.release(); }
      const stored = await first;
      assert.equal(stored.status, 'succeeded');
      assert.match(stored.answer.text, /18\.00/);
      assert.deepEqual(stored.answer.basis, { month: '2026-11', years: [2026], dateRange: null });
      assert.deepEqual((await op(owner, conversation, firstKey, peerClient).expect(200)).body.data, stored);
      assert.deepEqual((await op(otherLogin, conversation, firstKey, peerClient).expect(200)).body.data, stored);
      assert.equal((await cancel(owner, conversation, firstKey).expect(200)).body.data.status, 'succeeded');
      assert.equal(upstream.requests.length, 1);
    });

    await check('追问携带同会话历史并使用已切换的密钥，成功记录保留已报告用量', async () => {
      upstream.respond = async () => answer('18.00 元是 11 月 3 日的一笔便利店支出。');
      const second = id();
      const result = (await ask(owner, conversation, second, '这笔消费是哪天的？').expect(200)).body.data;
      assert.equal(result.status, 'succeeded');
      assert.equal(upstream.requests[1].slot, 2);
      assert.equal(upstream.requests[1].input.conversation.history[0].question, '本月共花了多少？');
      assert.match(upstream.requests[1].input.conversation.history[0].answer, /18\.00/);
      const facts = await prisma.aiQuestionOperation.findMany({ where: { conversationId: conversation }, orderBy: { position: 'asc' } });
      assert.deepEqual(facts.map(row => [row.configVersion, row.inputTokens, row.outputTokens]),
        [['isolated-v1:1', 319, 27], ['isolated-v1:2', 319, 27]]);
      process.env.AI_MODEL_ACTIVE_SLOT = '3';
      await ask(owner, conversation, id(), '同一会话第三问').expect(200);
      assert.equal(upstream.requests[2].slot, 3);
      const history = (await get(otherLogin, `conversations/${conversation}/operations?before=3`).expect(200)).body.data.items;
      assert.deepEqual(history.map(row => row.position), [2, 1]);
      const conversations = (await get(owner, 'conversations').expect('Cache-Control', 'no-store').expect(200)).body.data;
      assert.equal(conversations.items[0].id, conversation);
      assert.deepEqual((await get(owner, `conversations?before=${conversation}`).expect(200)).body.data.items, []);
      await get(other, `conversations?before=${conversation}`).expect(404);
    });

    await check('配置缺失和容量超限都无上游调用，拒绝和超时保持原操作和用量语义', async () => {
      const count = upstream.requests.length;
      process.env.AI_MODEL_ACTIVE_SLOT = '4';
      const missing = (await ask(owner, conversation, id(), '配置缺失').expect(200)).body.data;
      assert.equal(missing.reason, 'unavailable');
      process.env.AI_MODEL_ACTIVE_SLOT = '3';
      const oversized = '数'.repeat(220);
      await prisma.ledgerEntry.createMany({ data: Array.from({ length: 850 }, () => ({
        id: id(), userId: owner.userId, direction: 'expense', occurredOn: new Date('2026-10-01'),
        amountMinor: 1n, note: oversized, createdAt: clock.now, updatedAt: clock.now,
      })) });
      const tooLarge = (await ask(owner, conversation, id(), '账单超过容量').expect(200)).body.data;
      assert.equal(tooLarge.reason, 'input_too_large');
      assert.equal(upstream.requests.length, count);
      await prisma.ledgerEntry.deleteMany({ where: { userId: owner.userId, occurredOn: new Date('2026-10-01') } });

      upstream.respond = async () => globalThis.Response.json({ error: { message: 'fixture rejected value' } }, { status: 401 });
      const denied = (await ask(owner, conversation, id(), '凭据失效').expect(200)).body.data;
      assert.equal(denied.reason, 'credentials_rejected');
      assert.ok(!JSON.stringify(denied).includes('fixture rejected value'));
      upstream.respond = async () => { throw new globalThis.DOMException('fixture timeout', 'TimeoutError'); };
      const timed = id();
      const unknown = (await ask(owner, conversation, timed, '超时').expect(200)).body.data;
      assert.equal(unknown.status, 'unknown');
      assert.equal((await ask(owner, conversation, timed, '超时', peerClient).expect(200)).body.data.status, 'unknown');
      assert.equal(upstream.requests.length, count + 2);
      const timedFact = await prisma.aiQuestionOperation.findUnique({
        where: { conversationId_operationKey: { conversationId: conversation, operationKey: timed } },
      });
      assert.ok(timedFact.sendClaimedAt);
      assert.equal(timedFact.businessMonth, '2026-11');
      assert.deepEqual(timedFact.authorizedYears, [2026]);
      assert.equal(timedFact.providerId, 'huawei-maas');
      assert.equal(timedFact.modelName, model);
      assert.equal(timedFact.inputTokens, null);
      const timedCall = await usageStore.forOperation(timedFact.id);
      assert.equal(timedCall.dispatch, 'possible');
      assert.equal(timedCall.usageStatus, 'missing');
      assert.equal(timedCall.estimatedCost, null);
      assert.ok(timedCall.budgetCharge > 0n);
      assert.ok(timedCall.leaseUntil > clock.now);
      await ask(owner, conversation, id(), '上个模型调用仍可能在途', peerClient).expect(409);
      clock.now = new Date(clock.now.getTime() + 90_001);
    });

    await check('另一实例先取消时不会发送，已经发送的迟到答复不能覆盖取消', async () => {
      const count = upstream.requests.length;
      const ledger = app.get(AiLedgerInputService);
      const original = ledger.prepare.bind(ledger);
      const ready = gate(), release = gate();
      ledger.prepare = async (...args) => { ready.release(); await release.ready; return original(...args); };
      const before = id();
      const beforeResult = ask(owner, conversation, before, '发送前取消').expect(200).then(result => result.body.data);
      try {
        await waitFor(ready.ready);
        assert.equal((await cancel(owner, conversation, before).expect(200)).body.data.status, 'cancelled');
      } finally {
        ledger.prepare = original;
        release.release();
      }
      assert.equal((await beforeResult).status, 'cancelled');
      assert.equal(upstream.requests.length, count);

      const store = app.get(AiConversationStore);
      const claim = store.claim.bind(store);
      const claimed = gate(), handoff = gate();
      const beforeHandoff = id();
      store.claim = async (...args) => {
        const slot = await claim(...args);
        claimed.release();
        await handoff.ready;
        return slot;
      };
      const reserved = ask(owner, conversation, beforeHandoff, '分配席位后传输前取消').expect(200).then(result => result.body.data);
      try {
        await waitFor(claimed.ready);
        assert.equal((await cancel(owner, conversation, beforeHandoff).expect(200)).body.data.status, 'cancelled');
      } finally {
        store.claim = claim;
        handoff.release();
      }
      assert.equal((await reserved).status, 'cancelled');
      const beforeHandoffFact = await prisma.aiQuestionOperation.findUniqueOrThrow({
        where: { conversationId_operationKey: { conversationId: conversation, operationKey: beforeHandoff } },
      });
      const unused = await usageStore.forOperation(beforeHandoffFact.id);
      assert.equal(unused.dispatch, 'not_sent');
      assert.equal(unused.budgetCharge, 0n);
      assert.equal(upstream.requests.length, count);

      const after = id();
      const started = gate(), response = gate(), aborted = gate();
      upstream.respond = async signal => {
        signal.addEventListener('abort', aborted.release, { once: true });
        started.release();
        await response.ready;
        return answer();
      };
      const afterResult = ask(owner, conversation, after, '发送后取消').expect(200).then(result => result.body.data);
      try {
        await waitFor(started.ready);
        await cancel(owner, conversation, after).expect(200);
        await waitFor(aborted.ready);
      } finally { response.release(); }
      const cancelled = await afterResult;
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.answer, null);
      assert.equal(upstream.requests.length, count + 1);
    });

    await check('已发送操作遇到另一实例撤权，只保留调用事实，不发布答复', async () => {
      const started = gate(), response = gate();
      upstream.respond = async () => { started.release(); await response.ready; return answer(); };
      const key = id();
      const result = ask(owner, conversation, key, '发送后撤回').expect(200).then(res => res.body.data);
      try {
        await waitFor(started.ready);
        await setConsent(owner, false, peerClient);
      } finally { response.release(); }
      const failed = await result;
      assert.equal(failed.reason, 'authorization_lost');
      assert.equal(failed.answer, null);
      const persisted = await prisma.aiQuestionOperation.findUniqueOrThrow({ where: {
        conversationId_operationKey: { conversationId: conversation, operationKey: key },
      } });
      assert.equal(persisted.inputTokens, 319);
      const charged = await usageStore.forOperation(persisted.id);
      assert.equal(charged.dispatch, 'sent');
      assert.equal(charged.cachedInputTokens, 128);
      assert.equal(charged.budgetCharge, 603_120n);
      await ask(owner, conversation, id(), '已撤权', peerClient).expect(403);
      assert.equal((await op(owner, conversation, firstKey).expect(200)).body.data.status, 'succeeded');
    });

    await check('发送资格确认丢失时不启动网络，相同键恢复保持未知', async () => {
      await setConsent(owner, true);
      const candidate = await openConversation(owner, await foreground(owner));
      const store = app.get(AiConversationStore);
      const actual = store.claim.bind(store);
      const count = upstream.requests.length;
      const key = id();
      store.claim = async (...args) => {
        await actual(...args);
        throw new ServiceUnavailableException();
      };
      try {
        await ask(owner, candidate, key, '发送资格结果未确认').expect(503);
      } finally { store.claim = actual; }
      assert.equal((await op(owner, candidate, key, peerClient).expect(200)).body.data.status, 'pending');
      const claimed = await prisma.aiQuestionOperation.findUniqueOrThrow({
        where: { conversationId_operationKey: { conversationId: candidate, operationKey: key } },
      });
      const call = await usageStore.forOperation(claimed.id);
      assert.equal(call.dispatch, 'possible');
      assert.equal(call.observedAt, null);
      assert.ok(call.budgetCharge > 0n);
      clock.now = new Date(clock.now.getTime() + 90_001);
      assert.equal((await ask(owner, candidate, key, '发送资格结果未确认', peerClient).expect(200)).body.data.status, 'unknown');
      assert.equal(upstream.requests.length, count);
    });

    await check('回答事务失败后重启按原键恢复，到期未知仍禁止重发', async () => {
      await setConsent(owner, true);
      const revision = await foreground(owner);
      const newConversation = await openConversation(owner, revision);
      const key = id();
      const count = upstream.requests.length;
      upstream.respond = async () => answer();
      const originalBalance = (await balance(owner)).balance;
      await instance.query(db, `CREATE TRIGGER ai_fixture_answer_failure BEFORE UPDATE ON ai_question_operations
        FOR EACH ROW BEGIN IF NEW.state = 'succeeded' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'; END IF; END`);
      try {
        await ask(owner, newConversation, key, '回答提交失败').expect(503);
      } finally {
        await instance.query(db, 'DROP TRIGGER ai_fixture_answer_failure');
      }
      assert.equal((await op(owner, newConversation, key, peerClient).expect(200)).body.data.status, 'pending');
      const persisted = await prisma.aiQuestionOperation.findUniqueOrThrow({
        where: { conversationId_operationKey: { conversationId: newConversation, operationKey: key } },
      });
      const call = await usageStore.forOperation(persisted.id);
      assert.equal(call.dispatch, 'sent');
      assert.equal(call.usageStatus, 'complete');
      assert.equal(call.estimatedCost, 603_120n);
      assert.equal((await balance(owner)).balance, originalBalance);
      assert.notEqual((await balance(owner)).reserved, '0');
      await app.close();
      apps.splice(apps.indexOf(app), 1);
      const recovered = await open();
      const afterRestart = request(recovered.getHttpServer());
      client = afterRestart;
      clock.now = new Date(clock.now.getTime() + 90_001);
      assert.equal((await op(owner, newConversation, key, afterRestart).expect(200)).body.data.status, 'unknown');
      assert.equal((await ask(owner, newConversation, key, '回答提交失败', afterRestart).expect(200)).body.data.status, 'unknown');
      assert.equal((await balance(owner)).balance, originalBalance);
      assert.equal((await balance(owner)).reserved, '0');
      assert.equal(upstream.requests.length, count + 1);
      assert.equal((await ask(owner, newConversation, id(), '用户主动的新问答', afterRestart).expect(200)).body.data.status, 'succeeded');
      assert.equal(upstream.requests.at(-1).input.conversation.history.length, 0);
    });

    await check('跨实例三个槽位轮换，满载停止外发，重放只保留一条用量', async () => {
      const pool = await open();
      const poolClient = request(pool.getHttpServer());
      const actors = [];
      const active = process.env.AI_MODEL_ACTIVE_SLOT;
      delete process.env.AI_MODEL_ACTIVE_SLOT;
      clock.now = new Date('2026-11-27T04:23:00Z');
      for (let i = 0; i < 4; i += 1) {
        const actor = await account(`ai_pool_${i}`);
        const target = i % 2 === 0 ? poolClient : peerClient;
        await setConsent(actor, true, target);
        actors.push({ actor, target, conversation: await openConversation(actor, await foreground(actor, target), target), key: id() });
      }
      const started = gate(), response = gate();
      const initialCalls = upstream.requests.length;
      upstream.respond = async () => {
        if (upstream.requests.length === initialCalls + 3) started.release();
        await response.ready;
        return answer();
      };
      const activeActors = actors.slice(0, 3);
      const running = activeActors.map(({ actor, target, conversation: activeConversation, key }) =>
        ask(actor, activeConversation, key, '合成并发问答', target).expect(200).then(value => value.body.data));
      try {
        await waitFor(started.ready);
        assert.deepEqual(upstream.requests.slice(initialCalls).map(row => row.slot).sort(), [1, 2, 3]);
        const fourth = actors[3];
        const result = (await ask(fourth.actor, fourth.conversation, fourth.key, '合成并发问答', fourth.target).expect(200)).body.data;
        assert.equal(result.reason, 'capacity_limit');
        assert.equal(upstream.requests.length, initialCalls + 3);
        const first = actors[0];
        assert.equal((await ask(first.actor, first.conversation, first.key, '合成并发问答', peerClient).expect(200)).body.data.status,
          'pending');
      } finally {
        response.release();
        process.env.AI_MODEL_ACTIVE_SLOT = active;
        await Promise.all(running);
      }
      for (const { actor, target, conversation: activeConversation, key } of activeActors) {
        assert.equal((await op(actor, activeConversation, key, target).expect(200)).body.data.status, 'succeeded');
      }
      const window = { environment: 'test', from: new Date('2026-11-27T04:00:00Z'), to: new Date('2026-11-27T05:00:00Z'),
        model, scope: 'current_year' };
      const [report] = await usageStore.summarize(window);
      assert.equal(report.dispatch, 'sent');
      assert.equal(report.usageStatus, 'complete');
      assert.equal(report._count._all, 3);
      assert.equal(report._sum.cachedInputTokens, 384);
      assert.deepEqual(await usageStore.summarize({ ...window, environment: 'development' }), []);
      assert.deepEqual(await usageStore.summarize({ ...window, scope: 'additional_years' }), []);
    });

    await check('请求前锁定价表，项目预算跨实例生效，缺用量的有效答复免扣', async () => {
      const pool = await open();
      const poolClient = request(pool.getHttpServer());
      const pricing = pool.get(AiTokenPricing);
      const original = pricing.resolve.bind(pricing);
      const makeConversation = async (name, target) => {
        const actor = await account(name);
        await setConsent(actor, true, target);
        return { actor, target, conversation: await openConversation(actor, await foreground(actor, target), target) };
      };
      const first = await makeConversation('ai_budget_first', poolClient);
      const second = await makeConversation('ai_budget_second', peerClient);
      const initialCalls = upstream.requests.length;
      const version = 'fixture-admin-custom-1';
      const started = gate(), response = gate();
      const key = id();
      const active = process.env.AI_MODEL_ACTIVE_SLOT;
      delete process.env.AI_MODEL_ACTIVE_SLOT;
      process.env.AI_MODEL_DAILY_BUDGET_YUAN = '3';
      clock.now = new Date('2026-11-28T03:00:00Z');
      pricing.resolve = () => ({ version, rates: { cached: 1, uncached: 100_000, output: 1_000_000 } });
      upstream.respond = async () => { started.release(); await response.ready; return answer(); };
      const running = ask(first.actor, first.conversation, key, '冻结当时价格', poolClient).expect(200).then(value => value.body.data);
      try {
        await waitFor(started.ready);
        pricing.resolve = original;
        const blocked = (await ask(second.actor, second.conversation, id(), '预算暂时占满', peerClient).expect(200)).body.data;
        assert.equal(blocked.reason, 'budget_limit');
        assert.equal(upstream.requests.length, initialCalls + 1);
      } finally {
        pricing.resolve = original;
        response.release();
        assert.equal((await running).status, 'succeeded');
      }
      const lookup = async (conversationId, operationKey) => {
        const fact = await prisma.aiQuestionOperation.findUniqueOrThrow({ where: { conversationId_operationKey: { conversationId, operationKey } } });
        return usageStore.forOperation(fact.id);
      };
      try {
        const priced = await lookup(first.conversation, key);
        assert.equal(priced.priceVersion, version);
        assert.equal(priced.quotePoints, 5n);
        assert.equal(priced.estimatedCost, 603_120n);
        assert.ok(!Object.hasOwn(priced, 'credentialLeaseKey'));
        upstream.respond = async () => {
          const body = await answer().json();
          delete body.usage.input_tokens_details;
          return globalThis.Response.json(body);
        };
        const missingKey = id();
        const missing = (await ask(second.actor, second.conversation, missingKey, '缺缓存用量', peerClient).expect(200)).body.data;
        assert.equal(missing.status, 'succeeded');
        const missingUsage = await lookup(second.conversation, missingKey);
        assert.equal(missingUsage.usageStatus, 'missing');
        assert.equal(missingUsage.quotePoints, 0n);
        assert.equal(missingUsage.estimatedCost, null);
        assert.ok(missingUsage.budgetCharge > 2_000_000_000n);
        assert.equal((await ask(second.actor, second.conversation, id(), '预算不足', peerClient).expect(200)).body.data.reason,
          'budget_limit');
        await usageStore.observe(missingUsage.operationId, { dispatch: 'sent', terminal: true,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } });
        assert.deepEqual(await lookup(second.conversation, missingKey), missingUsage);
      } finally {
        process.env.AI_MODEL_ACTIVE_SLOT = active;
        process.env.AI_MODEL_DAILY_BUDGET_YUAN = '20';
      }
    });

    await check('异常推理计数或模型不符时保留预算，下一轮超过上限则拒绝外发', async () => {
      const actor = await account('ai_anomalous_usage');
      await setConsent(actor, true, peerClient);
      const previousBudget = process.env.AI_MODEL_DAILY_BUDGET_YUAN;
      const previousResponse = upstream.respond;
      const cases = [
        {
          at: '2026-12-01T03:00:00Z', status: 'succeeded', reason: null,
          model, outputDetails: { reasoning_tokens: 1500 },
        },
        { at: '2026-12-02T03:00:00Z', status: 'failed', reason: 'invalid_answer', model: 'unapproved-model' },
      ];
      process.env.AI_MODEL_DAILY_BUDGET_YUAN = '3';
      try {
        for (const fixture of cases) {
          clock.now = new Date(fixture.at);
          const conversation = await openConversation(actor, await foreground(actor, peerClient), peerClient);
          upstream.respond = async () => {
            const body = await answer().json();
            body.model = fixture.model;
            body.usage = {
              input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1,
              output_tokens_details: fixture.outputDetails, total_tokens: 11,
            };
            return globalThis.Response.json(body);
          };
          const key = id();
          const initialRequests = upstream.requests.length;
          const result = (await ask(actor, conversation, key, '核对异常用量', peerClient).expect(200)).body.data;
          assert.equal(result.status, fixture.status);
          assert.equal(result.reason, fixture.reason);
          const operation = await prisma.aiQuestionOperation.findUniqueOrThrow({
            where: { conversationId_operationKey: { conversationId: conversation, operationKey: key } },
          });
          const call = await usageStore.forOperation(operation.id);
          assert.equal(call.usageStatus, 'invalid');
          assert.equal(call.quotePoints, 0n);
          assert.equal(call.estimatedCost, null);
          assert.equal(call.budgetCharge, 2_129_920_000n);
          const denied = (await ask(actor, conversation, id(), '费用门禁已达上限', peerClient).expect(200)).body.data;
          assert.equal(denied.reason, 'budget_limit');
          assert.equal(upstream.requests.length, initialRequests + 1);
        }
      } finally {
        process.env.AI_MODEL_DAILY_BUDGET_YUAN = previousBudget;
        upstream.respond = previousResponse;
      }
    });

    await check('#140 流式首问原子结算、平台承担差额、跨会话防重与不足拦截', async () => {
      clock.now = new Date('2026-12-04T07:00:00Z');
      const actor = await account('ai_points_30', id(), 30n);
      const otherSession = await account(null, actor.userId);
      const unfunded = await account('ai_points_29', id(), 29n);
      await setConsent(actor, true);
      await setConsent(unfunded, true);
      const [live, second, low] = await Promise.all([
        foreground(actor).then(revision => openConversation(actor, revision)),
        foreground(otherSession, peerClient).then(revision => openConversation(otherSession, revision, peerClient)),
        foreground(unfunded).then(revision => openConversation(unfunded, revision)),
      ]);
      const before = upstream.requests.length;
      assert.equal((await ask(unfunded, low, id(), '余额只有29').expect(200)).body.data.reason, 'points_insufficient');
      assert.equal(upstream.requests.length, before);
      const ready = gate(), resume = gate();
      const original = upstream.respond;
      const operationKey = id();
      upstream.respond = async () => {
        ready.release();
        await resume.ready;
        return streamReply('本月测试支出18元。', { input_tokens: 139000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 });
      };
      try {
        const send = async () => put(actor, questionPath(live, operationKey) + '/stream', { question: '测试流式收费' })
          .buffer(true).expect('Content-Type', /text\/event-stream/).expect(200);
        const running = send();
        try {
          await waitFor(ready.ready);
          assert.equal((await balance(actor)).reserved, '1');
          await ask(otherSession, second, id(), '另一设备重叠请求', peerClient).expect(409);
          assert.equal((await op(actor, live, operationKey, peerClient).expect(200)).body.data.status, 'pending');
        } finally { resume.release(); }
        const frames = decodeEvents((await running).text);
        assert.ok(frames.some(frame => frame.name === 'delta' && frame.payload.text.includes('测试')));
        const terminal = frames.at(-1);
        assert.equal(terminal.name, 'result');
        assert.equal(terminal.payload.status, 'succeeded');
        assert.deepEqual(terminal.payload.points, { businessDay: '2026-12-04', quoted: '42', charged: '30', covered: '12' });
        assert.equal((await balance(actor)).balance, '20');
        assert.equal((await balance(actor)).reserved, '0');
        const summary = (await client.get('/engagement/summary').set('Authorization', `Bearer ${actor.token}`).expect(200)).body.data;
        assert.equal(summary.tasks.find(task => task.kind === 'ai').state, 'completed');
        assert.deepEqual(await prisma.pointEntry.findMany({ where: { userId: actor.userId }, orderBy: { sequence: 'asc' },
          select: { delta: true, reason: true } }), [
          { delta: 30n, reason: 'checkin' }, { delta: -30n, reason: 'ai_cost' }, { delta: 20n, reason: 'ai' },
        ]);
        assert.deepEqual((await op(actor, live, operationKey).expect(200)).body.data, terminal.payload);
        assert.deepEqual(decodeEvents((await send()).text), [terminal]);
        assert.equal((await ask(actor, live, id(), '首问奖励后仍不足30').expect(200)).body.data.reason, 'points_insufficient');
        assert.equal(upstream.requests.length, before + 1);
      } finally { upstream.respond = original; }
    });

    await check('#140 可信输出上限未产出正文仍结算，推理片段标明未完成并保留本人恢复', async () => {
      const actor = await account('ai_points_partial', id(), 40n);
      await setConsent(actor, true);
      const conversationId = await openConversation(actor, await foreground(actor));
      const key = id();
      const original = upstream.respond;
      upstream.respond = async () => streamReply(undefined, { input_tokens: 84, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 48, output_tokens_details: { reasoning_tokens: 48 } }, '合成测试推理片段');
      try {
        const result = await put(actor, questionPath(conversationId, key) + '/stream', { question: '输出上限测试' })
          .buffer(true).expect(200);
        const frames = decodeEvents(result.text);
        assert.equal(frames.length, 1);
        assert.equal(frames[0].name, 'result');
        const terminal = frames[0].payload;
        assert.equal(terminal.status, 'failed');
        assert.equal(terminal.reason, 'output_limit');
        assert.equal(terminal.answer.text, '合成测试推理片段');
        assert.equal(terminal.answer.kind, 'reasoning');
        assert.equal(terminal.points.charged, '1');
        assert.equal((await balance(actor)).balance, '39');
        assert.equal((await balance(actor)).reserved, '0');
        assert.equal(await prisma.pointEntry.count({ where: { userId: actor.userId, reason: 'ai' } }), 0);
        assert.deepEqual((await op(actor, conversationId, key).expect(200)).body.data, terminal);
        await op(other, conversationId, key).expect(404);
      } finally { upstream.respond = original; }
    });

    await check('#140 首个片段之后撤权，晚到正文被拦截且释放预留', async () => {
      const actor = await account('ai_stream_revoke');
      await setConsent(actor, true);
      const conversationId = await openConversation(actor, await foreground(actor));
      const key = id();
      const original = upstream.respond;
      const item = { id: 'auth-check-item', type: 'message', role: 'assistant' };
      const firstSeen = gate();
      let send, end;
      upstream.respond = async () => new globalThis.Response(new globalThis.ReadableStream({
        start(controller) {
          const encoder = new globalThis.TextEncoder();
          send = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          end = () => controller.close();
          send({ type: 'response.created', response: { model } });
          send({ type: 'response.output_item.added', item });
          send({ type: 'response.output_text.delta', item_id: item.id, delta: '撤权前正文' });
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
      try {
        const running = put(actor, questionPath(conversationId, key) + '/stream', { question: '撤权前后' })
          .buffer(true).parse((response, done) => {
            let wire = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
              wire += chunk;
              if (wire.includes('撤权前正文')) firstSeen.release();
            });
            response.on('end', () => done(null, wire));
          }).expect(200).then(result => result.body);
        await waitFor(firstSeen.ready);
        await setConsent(actor, false, peerClient);
        send({ type: 'response.output_text.delta', item_id: item.id, delta: '撤权后不能显示' });
        send({ type: 'response.completed', response: { model, status: 'completed', output: [{ ...item,
          content: [{ type: 'output_text', text: '撤权前正文撤权后不能显示' }] }],
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 } } });
        end();
        const frames = decodeEvents(await running);
        assert.deepEqual(frames.filter(frame => frame.name === 'delta').map(frame => frame.payload.text), ['撤权前正文']);
        const terminal = frames.at(-1).payload;
        assert.equal(terminal.reason, 'authorization_lost');
        assert.equal(terminal.answer, null);
        assert.equal(terminal.points, undefined);
        assert.equal((await balance(actor)).reserved, '0');
        assert.equal((await balance(actor)).balance, '1000');
      } finally { upstream.respond = original; }
    });

    await check('#140 跨业务日按预留日期归属、随后请求不抢发首问奖励', async () => {
      clock.now = new Date('2026-12-04T15:59:59Z');
      const actor = await account('ai_points_midnight');
      await setConsent(actor, true);
      const conversationId = await openConversation(actor, await foreground(actor));
      const original = upstream.respond;
      upstream.respond = async () => {
        clock.now = new Date('2026-12-04T16:00:01Z');
        return answer();
      };
      try {
        const first = (await ask(actor, conversationId, id(), '午夜前预留').expect(200)).body.data;
        assert.equal(first.points.businessDay, '2026-12-04');
        const second = (await ask(actor, conversationId, id(), '次日问答').expect(200)).body.data;
        assert.equal(second.points.businessDay, '2026-12-05');
        const third = (await ask(actor, conversationId, id(), '同日追问').expect(200)).body.data;
        assert.equal(third.points.businessDay, '2026-12-05');
        assert.equal((await balance(actor)).balance, '1037');
        assert.equal(await prisma.pointEntry.count({ where: { userId: actor.userId, reason: 'ai' } }), 2);
      } finally { upstream.respond = original; }
    });

    await check('#140 答复写入跨截止时间，回滚扣分和奖励并保留上游用量', async () => {
      clock.now = new Date('2026-12-06T06:00:00Z');
      const actor = await account('ai_points_write_deadline');
      await setConsent(actor, true);
      const conversationId = await openConversation(actor, await foreground(actor));
      const key = id();
      const original = upstream.respond;
      upstream.respond = async () => answer();
      // The trigger signals that the final write has started, then waits for the test to pass the deadline.
      const ready = 'ai_fixture_answer_write_started';
      const resume = 'ai_fixture_answer_write_resume';
      await instance.query(db, `CREATE TRIGGER ai_fixture_answer_deadline BEFORE UPDATE ON ai_question_operations
        FOR EACH ROW BEGIN IF NEW.state = 'succeeded' THEN
          DO GET_LOCK('${ready}', 0);
          DO GET_LOCK('${resume}', 4);
          DO RELEASE_LOCK('${resume}');
          DO RELEASE_LOCK('${ready}');
        END IF; END`);
      try {
        const [lock] = await instance.query(db, 'SELECT GET_LOCK(?, 0) AS acquired', [resume]);
        assert.equal(Number(lock.acquired), 1);
        const running = ask(actor, conversationId, key, '最终写入跨截止时间').expect(200).then(result => result.body.data);
        try {
          const started = Date.now();
          for (;;) {
            const [state] = await instance.query(db, 'SELECT IS_USED_LOCK(?) AS holder', [ready]);
            if (state.holder !== null) break;
            assert.ok(Date.now() - started < 3500, '未进入答复写入');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          clock.now = new Date(clock.now.getTime() + 90_001);
        } finally {
          await instance.query(db, 'SELECT RELEASE_LOCK(?)', [resume]);
        }
        const result = await running;
        assert.equal(result.status, 'unknown');
        assert.equal(result.reason, 'outcome_unknown');
        assert.equal(result.answer, null);
        assert.equal(result.points, undefined);
        assert.deepEqual((await op(actor, conversationId, key).expect(200)).body.data, result);
        assert.deepEqual((await ask(actor, conversationId, key, '最终写入跨截止时间').expect(200)).body.data, result);
        const saved = await prisma.aiQuestionOperation.findUniqueOrThrow({
          where: { conversationId_operationKey: { conversationId, operationKey: key } },
        });
        const reservation = await prisma.pointReservation.findUniqueOrThrow({
          where: { userId_operationId: { userId: actor.userId, operationId: saved.id } },
        });
        assert.equal(reservation.state, 'released');
        assert.equal((await balance(actor)).reserved, '0');
        assert.equal((await balance(actor)).balance, '1000');
        assert.equal(await prisma.pointEntry.count({ where: { userId: actor.userId, reason: { in: ['ai_cost', 'ai'] } } }), 0);
        const call = await usageStore.forOperation(saved.id);
        assert.equal(call.dispatch, 'sent');
        assert.equal(call.usageStatus, 'complete');
      } finally {
        upstream.respond = original;
        await instance.query(db, 'DROP TRIGGER ai_fixture_answer_deadline');
      }
    });

    await check('#140 截断终态不重复正文时，流式结果和原操作保留已验证的内容及实扣', async () => {
      const actor = await account('ai_points_truncated_text');
      await setConsent(actor, true);
      const conversationId = await openConversation(actor, await foreground(actor));
      const key = id();
      const item = { id: 'fixture-partial', type: 'message', role: 'assistant' };
      const original = upstream.respond;
      const events = [
        { type: 'response.created', response: { model } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: '已生成的支出小结。' },
        { type: 'response.incomplete', response: {
          model, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
          usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4096 },
        } },
      ];
      upstream.respond = async () => new globalThis.Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
      try {
        const wire = (await put(actor, questionPath(conversationId, key) + '/stream', { question: '保留截断正文' })
          .buffer(true).expect(200)).text;
        const frames = decodeEvents(wire);
        assert.equal(frames[0].payload.text, '已生成的支出小结。');
        const terminal = frames.at(-1).payload;
        assert.equal(terminal.reason, 'output_limit');
        assert.equal(terminal.answer.text, '已生成的支出小结。');
        assert.ok(BigInt(terminal.points.charged) > 0n);
        assert.deepEqual((await op(actor, conversationId, key).expect(200)).body.data, terminal);
        assert.equal(await prisma.pointEntry.count({ where: { userId: actor.userId, reason: 'ai' } }), 0);
      } finally { upstream.respond = original; }
    });

    if (runLive) {
      await check('真实华为云 MaaS 使用三把配置密钥完成合成首问、追问与原操作查询', async () => {
        for (const name of keyNames) {
          if (!previous[name]) throw new Error('缺少受保护的模型测试凭据');
          process.env[name] = previous[name];
        }
        const calls = [];
        delete process.env.AI_MODEL_ACTIVE_SLOT;
        clock.now = new Date('2026-12-07T04:23:00Z');
        await prisma.aiModelBudget.update({ where: { environment: 'test' }, data: { lastSlot: 0 } });
        const { createHuaweiFetch } = await load('ai/ai-huawei-fetch.js');
        const fetchHuawei = createHuaweiFetch();
        const live = await open((url, options) => {
          calls.push(keyNames.findIndex(name => options.headers.Authorization === `Bearer ${process.env[name]}`) + 1);
          return fetchHuawei(url, options);
        });
        const liveClient = request(live.getHttpServer());
        const historyRevision = await foreground(owner, liveClient);
        const liveConversation = await openConversation(owner, historyRevision, liveClient);
        const prompts = [
          '请根据合成的 11 月账单告诉我本月总支出，用一句话回答。',
          '根据刚才的账单，请用一句话说明这一笔是哪一天发生的。',
          '仅用一句话说明这里的月预算是否已设置。',
        ];
        for (const [index, question] of prompts.entries()) {
          const slot = String(index + 1);
          const operationKey = id();
          const result = (await ask(owner, liveConversation, operationKey, question, liveClient).expect(200)).body.data;
          assert.equal(result.status, 'succeeded', `真实调用槽位 ${slot} 未成功，状态 ${result.status}，类别 ${result.reason}`);
          assert.ok(result.answer.text.length > 0);
          const recovered = (await op(owner, liveConversation, operationKey, liveClient).expect(200)).body.data;
          assert.ok(recovered.answer.text === result.answer.text);
          const text = result.answer.text.replace(/[*_]/g, '');
          if (index === 0) assert.ok(/18(?:\.00)?\s*(元|人民币)/.test(text), '未核对到合成账单金额');
          if (index === 1) assert.ok(/11\s*月\s*0?3\s*[日号]|2026-11-03/.test(text), '未核对到追问日期');
          if (index === 2) assert.ok(/未设置|没有设置|未设定|未提供/.test(text), '未核对到未设月预算');
          const fact = await prisma.aiQuestionOperation.findUniqueOrThrow({
            where: { conversationId_operationKey: { conversationId: liveConversation, operationKey } },
          });
          assert.ok(fact.inputTokens > 0);
          assert.ok(fact.outputTokens > 0);
          assert.equal(fact.configVersion, `isolated-v1:${slot}`);
          const metered = await usageStore.forOperation(fact.id);
          assert.equal(metered.usageStatus, 'complete');
          assert.ok(metered.cachedInputTokens >= 0 && metered.cachedInputTokens <= metered.inputTokens);
          const quote = (BigInt(metered.inputTokens - metered.cachedInputTokens) * 1500n +
            BigInt(metered.cachedInputTokens) * 30n + BigInt(metered.outputTokens) * 6000n + 9_999_999n) / 10_000_000n;
          assert.equal(metered.quotePoints, quote);
          console.log(`[ai-live] slot=${slot} status=succeeded recovered=true input=${metered.inputTokens} cached=${metered.cachedInputTokens} output=${metered.outputTokens} points=${metered.quotePoints}`);
        }
        assert.deepEqual(calls, [1, 2, 3]);
      });
    }
  } finally {
    try {
      for (const app of apps.reverse()) await app.close();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
}
