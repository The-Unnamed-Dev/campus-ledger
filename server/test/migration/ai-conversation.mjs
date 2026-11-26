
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
const model = 'DeepSeek-V4.1-Flash';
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
    usage: { input_tokens: 319, output_tokens: 27 },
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
  const clock = { now: new Date('2026-11-26T05:00:00.000Z') };
  const apps = [];
  const db = await instance.createDatabase();
  const migrationEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  for (const name of keyNames) delete migrationEnv[name];
  const applied = await migrate({ root, env: migrationEnv });
  assert.equal(applied.code, 0, applied.output);
  const env = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db),
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
    AI_MODEL_ENABLED: 'true', AI_MODEL_ACTIVE_SLOT: '1', AI_MODEL_CONFIG_VERSION: 'isolated-v1',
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
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AI_CLOCK).useValue(() => clock.now)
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
    const client = request(app.getHttpServer());
    const peerClient = request(peer.getHttpServer());

    async function account(name, userId = id()) {
      if (name) await prisma.user.create({ data: { id: userId, account: name, passwordHash: 'fixture' } });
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
      assert.equal(timedFact.providerId, 'tongji-agi');
      assert.equal(timedFact.modelName, model);
      assert.equal(timedFact.inputTokens, null);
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
      await instance.query(db, `CREATE TRIGGER ai_fixture_answer_failure BEFORE UPDATE ON ai_question_operations
        FOR EACH ROW BEGIN IF NEW.state = 'succeeded' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'; END IF; END`);
      try {
        await ask(owner, newConversation, key, '回答提交失败').expect(503);
      } finally {
        await instance.query(db, 'DROP TRIGGER ai_fixture_answer_failure');
      }
      assert.equal((await op(owner, newConversation, key, peerClient).expect(200)).body.data.status, 'pending');
      await app.close();
      apps.splice(apps.indexOf(app), 1);
      const recovered = await open();
      const afterRestart = request(recovered.getHttpServer());
      clock.now = new Date(clock.now.getTime() + 90_001);
      assert.equal((await op(owner, newConversation, key, afterRestart).expect(200)).body.data.status, 'unknown');
      assert.equal((await ask(owner, newConversation, key, '回答提交失败', afterRestart).expect(200)).body.data.status, 'unknown');
      assert.equal(upstream.requests.length, count + 1);
      assert.equal((await ask(owner, newConversation, id(), '用户主动的新问答', afterRestart).expect(200)).body.data.status, 'succeeded');
      assert.equal(upstream.requests.at(-1).input.conversation.history.length, 0);
    });

    if (runLive) {
      await check('真实同济 AGI 使用三把配置密钥完成合成首问、追问与原操作查询', async () => {
        for (const name of keyNames) {
          if (!previous[name]) throw new Error('缺少受保护的模型测试凭据');
          process.env[name] = previous[name];
        }
        const calls = [];
        const live = await open((url, options) => {
          calls.push({ slot: process.env.AI_MODEL_ACTIVE_SLOT });
          return globalThis.fetch(url, options);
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
          process.env.AI_MODEL_ACTIVE_SLOT = slot;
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
          console.log(`[ai-live] slot=${slot} status=succeeded transport_calls=${calls.length} recovered=true usage=${fact.inputTokens}/${fact.outputTokens}`);
        }
        assert.deepEqual(calls.map(call => call.slot), ['1', '2', '3']);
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
