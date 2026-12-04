
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const consentMigration = '20261126120000_ai_consent';
const conversationMigration = '20261126130000_ai_conversations';
const usageMigration = '20261127130000_ai_model_usage';
const settlementMigration = '20261127160000_ai_points_settlement';
const extendedMigration = '20261203160000_ai_extended_consent';

export async function aiMigrationChecks({ root, base, instance, check }) {
  for (const [migration, existingTables, label] of [
    [consentMigration, 0, '小禾授权'],
    [conversationMigration, 2, '小禾问答会话'],
    [usageMigration, 4, '小禾模型用量'],
    [settlementMigration, 6, '小禾积分结算回执'],
    [extendedMigration, undefined, '小禾账号级全部账单授权'],
  ]) {
    await aiUpgrade({ root, base, instance, check }, migration, existingTables, label);
  }
}

async function aiUpgrade({ root, base, instance, check }, migration, existingTables, label) {
  await check(`${label}随既有账号和账本升级，强制 DDL 失败后可恢复`, async () => {
    const settlement = migration === settlementMigration;
    const extended = migration === extendedMigration;
    const scratch = await mkdtemp(join(base, '.work-ai-'));
    const source = join(root, 'prisma/migrations');
    const target = join(scratch, 'migrations');
    const config = join(scratch, 'prisma.config.ts');
    const candidate = join(target, migration, 'migration.sql');
    try {
      await cp(join(base, 'fixtures/prisma.config.ts'), config);
      await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      await mkdir(target);
      for (const name of await readdir(source)) {
        if (name === 'migration_lock.toml' || name < migration) {
          await cp(join(source, name), join(target, name), { recursive: true });
        }
      }
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const deploy = () => migrate({ root, config, env });
      const baseline = await deploy();
      assert.equal(baseline.code, 0, baseline.output);
      const fixture = await seedLedgerHistory(instance, db);
      const id = ledgerId();
      const insert = entryId => instance.query(db, `INSERT INTO ledger_entries
        (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
        VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`,
      [entryId, fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
      await insert(id);
      const baselineHistory = await snapshotLedgerHistory(instance, db);
      const baselineEntries = await instance.query(db, 'SELECT * FROM ledger_entries');
      existingTables ??= (await instance.query(db, "SHOW TABLES LIKE 'ai%'")).length;
      assert.equal((await instance.query(db, "SHOW TABLES LIKE 'ai%'")).length, existingTables);
      if (existingTables) {
        await instance.query(db, 'INSERT INTO ai_consents VALUES (?,?,?,?)',
          [fixture.userId, 1, 'a'.repeat(64), fixture.now]);
      }
      let operationId;
      if (migration === usageMigration || settlement) {
        const conversationId = ledgerId();
        operationId = ledgerId();
        await instance.query(db, `INSERT INTO ai_conversations
          (id,user_id,session_id,foreground_revision,created_at) VALUES (?,?,?,?,?)`,
        [conversationId, fixture.userId, ledgerId(), 'a'.repeat(64), fixture.now]);
        await instance.query(db, `INSERT INTO ai_question_operations
          (id,conversation_id,operation_key,position,question,state,created_at,expires_at,input_tokens,output_tokens)
          VALUES (?,?,?,1,'历史测试问题','failed',?,?,12,3)`,
        [operationId, conversationId, ledgerId(), fixture.now, fixture.now]);
      }

      const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
      await mkdir(dirname(candidate));
      await writeFile(candidate, (settlement || extended ? sql : sql.slice(0, sql.indexOf(';') + 1)) + '\nINVALID_AI_DDL;\n');
      assert.notEqual((await deploy()).code, 0);
      assert.equal((await instance.query(db, "SHOW TABLES LIKE 'ai%'")).length, existingTables + (settlement || extended ? 0 : 1));
      if (settlement) {
        assert.equal((await instance.query(db, "SHOW COLUMNS FROM ai_question_operations LIKE 'points_settlement'")).length, 1);
      }
      await assertFailedHistoryBlocksDeploy(instance, db, deploy);

      await writeFile(candidate, sql);
      const recovered = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
        'migrate', 'resolve', '--rolled-back', migration, '--config', config],
      { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
      assert.equal(recovered.code, 0, recovered.output);
      const upgraded = await deploy();
      assert.equal(upgraded.code, 0, upgraded.output);
      assert.equal((await instance.query(db, "SHOW TABLES LIKE 'ai%'")).length, existingTables + (settlement || extended ? 0 : 2));
      assert.equal((await deploy()).code, 0);
      assert.equal(await snapshotLedgerHistory(instance, db), baselineHistory);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), baselineEntries);
      const consents = await instance.query(db, 'SELECT user_id, granted, revision FROM ai_consents');
      if (operationId) {
        await instance.query(db, "UPDATE ai_question_operations SET reason='provider_limit' WHERE id=?", [operationId]);
        const [oldOperation] = await instance.query(db,
          'SELECT reason,input_tokens,output_tokens FROM ai_question_operations WHERE id=?', [operationId]);
        assert.deepEqual([oldOperation.reason, Number(oldOperation.input_tokens), Number(oldOperation.output_tokens)],
          ['provider_limit', 12, 3]);
        assert.deepEqual(await instance.query(db, 'SELECT operation_id FROM ai_model_calls'), []);
        if (settlement) {
          const [receipt] = await instance.query(db, 'SELECT points_settlement FROM ai_question_operations WHERE id=?', [operationId]);
          assert.equal(receipt.points_settlement, null);
        }
      }
      assert.equal(consents.length, existingTables ? 1 : 0);
      if (existingTables) {
        assert.equal(consents[0].user_id, fixture.userId);
        assert.equal(Number(consents[0].granted), 1);
        assert.equal(consents[0].revision, 'a'.repeat(64));
        if (extended) {
          const [oldConsent] = await instance.query(db, 'SELECT extended_revision FROM ai_consents WHERE user_id=?', [fixture.userId]);
          assert.equal(oldConsent.extended_revision, null);
          await instance.query(db, 'UPDATE ai_consents SET extended_revision=revision WHERE user_id=?', [fixture.userId]);
          await instance.query(db, 'UPDATE ai_consents SET granted=0, revision=? WHERE user_id=?', ['b'.repeat(64), fixture.userId]);
          const [revoked] = await instance.query(db, 'SELECT revision, extended_revision FROM ai_consents WHERE user_id=?', [fixture.userId]);
          assert.notEqual(revoked.revision, revoked.extended_revision);
        }
        await instance.query(db, 'UPDATE ai_consents SET granted=0 WHERE user_id=?', [fixture.userId]);
        assert.equal(Number((await instance.query(db, 'SELECT granted FROM ai_consents'))[0].granted), 0);
      }
      await insert(ledgerId());
      assert.equal((await instance.query(db, 'SELECT id FROM ledger_entries WHERE user_id = ?', [fixture.userId])).length, 2);
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base));
      assert.ok(basename(scratch).startsWith('.work-ai-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { ready, release };
}

export async function aiChecks({ root, instance, check }) {
  const code = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { AI_CLOCK, AiAuthorizationService } = await code('ai/ai-authorization.service.js');
  const { AiHandoffUnknown, AiLedgerInputService } = await code('ai/ai-ledger-input.service.js');
  const { AiReadPrismaService } = await code('ai/ai-read-prisma.service.js');
  const db = await instance.createDatabase();
  const deployed = await migrate({ root, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) } });
  assert.equal(deployed.code, 0, deployed.output);
  const env = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db),
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const clock = { date: new Date('2026-11-20T02:00:00.000Z') };
  const apps = [];
  try {
    const open = async () => {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(AI_CLOCK).useValue(() => clock.date).compile();
      const app = module.createNestApplication();
      apps.push(app);
      app.useLogger(false);
      configureApp(app);
      await app.init();
      return app;
    };
    const first = await open();
    const second = await open();
    const prisma = first.get(PrismaService);
    const reader = first.get(AiLedgerInputService);
    const peerAuth = second.get(AiAuthorizationService);
    const http = request(first.getHttpServer());
    const peer = request(second.getHttpServer());
    const account = async (name, userId = ledgerId()) => {
      if (name) await prisma.user.create({ data: { id: userId, account: name, passwordHash: 'fixture' } });
      const sessionId = ledgerId();
      const token = randomBytes(32).toString('base64url');
      const now = new Date();
      await prisma.authSession.create({ data: {
        id: sessionId, userId, securityVersion: 0, tokenHash: createHash('sha256').update(token).digest('hex'),
        lastUsedAt: now, expiresAt: new Date(now.getTime() + 86400000),
      } });
      return { token, identity: { userId, sessionId } };
    };
    const owner = await account('ai_owner');
    const ownerPeer = await account(null, owner.identity.userId);
    const other = await account('ai_other');
    const get = (actor, client = http) => client.get('/ai/consent').set('Authorization', `Bearer ${actor.token}`).expect('Cache-Control', 'no-store');
    const put = (actor, path, data, client = http) => client.put(`/ai/${path}`).set('Authorization', `Bearer ${actor.token}`).send(data);
    const consent = async actor => {
      const current = (await get(actor).expect(200)).body.data;
      return (await put(actor, 'consent', { revision: current.revision, granted: true }).expect(200)).body.data;
    };
    const foreground = async (actor, state) => {
      const opened = (await put(actor, 'foreground', {
        revision: state.foreground.revision, consentRevision: state.revision,
      }).expect(200)).body.data;
      return opened.foreground.revision;
    };
    const rejectsCode = (promise, codeName) => assert.rejects(promise, error => error.getResponse().code === codeName);

    let ownerRevision, foregroundRevision;
    await check('小禾权限默认关闭，账号切换、过期授权写入和匿名请求被拦', async () => {
      await http.get('/ai/consent').expect(401);
      const initial = (await get(owner).expect(200)).body.data;
      assert.equal(initial.granted, false);
      await rejectsCode(reader.prepare(owner.identity, initial.foreground.revision, '账单', []), 'AI_CONSENT_REQUIRED');
      await put(other, 'consent', { revision: initial.revision, granted: true }).expect(409);
      await put(owner, 'consent', { revision: initial.revision, granted: true, userId: other.identity.userId }).expect(400);
      const granted = (await put(owner, 'consent', { revision: initial.revision, granted: true }).expect(200)).body.data;
      ownerRevision = granted.revision;
      await put(owner, 'consent', { revision: initial.revision, granted: true }).expect(409);
      assert.equal((await put(owner, 'consent', { revision: granted.revision, granted: true }).expect(200)).body.data.revision, granted.revision);
      foregroundRevision = await foreground(owner, granted);
      assert.equal((await get(other).expect(200)).body.data.granted, false);
    });

    let prior;
    await check('小禾完整当年明细、精确金额、逐字段遮盖、范围缩小和跨年确认', async () => {
      const categoryId = ledgerId();
      await prisma.category.create({ data: { id: categoryId, userId: owner.identity.userId,
        direction: 'expense', name: '深夜加餐', icon: 'food' } });
      const seed = async (actor, date, amountMinor, merchant, fields = {}) => {
        await prisma.ledgerEntry.create({ data: {
          id: ledgerId(), userId: actor.identity.userId, amountMinor, direction: 'expense',
          occurredOn: new Date(`${date}T00:00:00Z`), merchant, createdAt: clock.date, updatedAt: clock.date, ...fields,
        } });
      };
      await seed(owner, '2026-11-03', 1800n, '青禾便利店',
        { categoryId, scene: 'takeout', note: '买牛奶，付款人：测试名字，交易单号：TEST987654321' });
      await seed(owner, '2026-12-31', 1n, '年末预记', { note: owner.identity.userId, scene: 'TEST_SCENE_ID' });
      await seed(owner, '2025-12-31', 999999999999n, '上一年末');
      await seed(owner, '2024-01-01', 99n, '两年前');
      await seed(other, '2026-11-03', 5000n, '他人账本');
      const prepared = await reader.prepare(owner.identity, foregroundRevision, '本年度账单', []);
      const seen = await reader.handoff(prepared, input => ({ response: Promise.resolve(input) }));
      assert.deepEqual(seen.ledger.entries, [
        { date: '2026-11-03', direction: 'expense', amount: '18.00', category: '深夜加餐', scene: 'takeout',
          merchant: '青禾便利店', note: '买牛奶，付款人：[已遮盖]，交易单号：[已遮盖]' },
        { date: '2026-12-31', direction: 'expense', amount: '0.01', category: null, scene: null, merchant: '年末预记', note: '[已遮盖]' },
      ]);
      assert.equal(seen.ledger.currentMonthBudget, null);
      assert.deepEqual(seen.ledger.monthlyExpenseTotals, { '2026-11': '18.00', '2026-12': '0.01' });
      assert.equal(seen.ledger.currentMonthBudgetRemaining, null);
      assert.deepEqual(Object.keys(seen).sort(), ['conversation', 'ledger']);
      assert.ok(!JSON.stringify(seen).includes(owner.identity.userId));
      await rejectsCode(reader.handoff(prepared, () => assert.fail('prepared input used twice')), 'AI_AUTHORIZATION_CONFLICT');
      await rejectsCode(reader.prepare(owner.identity, foregroundRevision, '比较去年', [],
        { startOn: '2025-12-31', endOn: '2026-01-01' }), 'AI_YEARS_REQUIRED');
      await put(owner, 'foreground/years', { revision: foregroundRevision, years: [2025] }).expect(200);
      await prisma.budget.create({ data: { userId: owner.identity.userId, period: 'month',
        startOn: new Date('2026-11-01T00:00:00Z'), amountMinor: 0n, version: 1 } });
      prior = await reader.prepare(owner.identity, foregroundRevision, '过去两年', [],
        { startOn: '2025-12-01', endOn: '2026-11-30' });
      assert.deepEqual(prior.input.ledger.entries.map(row => row.amount), ['9999999999.99', '18.00']);
      assert.equal(prior.input.ledger.currentMonthBudget, '0.00');
      assert.deepEqual(prior.input.ledger.monthlyExpenseTotals, { '2025-12': '9999999999.99', '2026-11': '18.00' });
      assert.equal(prior.input.ledger.currentMonthBudgetRemaining, '-18.00');
      await seed(owner, '2026-11-03', 500n, '收入', { direction: 'income' });
      await seed(owner, '2026-11-10', 1n, '其余支出');
      const partial = await reader.prepare(owner.identity, foregroundRevision, '三号花了多少', [],
        { startOn: '2026-11-03', endOn: '2026-11-03' });
      assert.deepEqual(partial.input.ledger.monthlyExpenseTotals, { '2026-11': '18.00' });
      assert.equal(partial.input.ledger.currentMonthBudgetRemaining, null);
      const followup = await reader.prepare(owner.identity, foregroundRevision, '继续', [
        { authorization: prior.authorization, question: '过去两年', answer: '上一年和今年的回答' },
      ]);
      assert.deepEqual(followup.input.conversation.history, [{ question: '过去两年', answer: '上一年和今年的回答' }]);
      assert.equal(followup.input.ledger.currentMonthBudgetRemaining, '-18.01');
    });

    await check('全部账单授权按账号持久化，默认仍限今年，按需追加且可撤回', async () => {
      const actor = await account('ai_extended');
      const device = await account(null, actor.identity.userId);
      const legacy = await consent(actor);
      assert.equal(legacy.extendedGranted, false);
      const upgraded = (await put(actor, 'consent', { revision: legacy.revision, granted: true, extended: true }).expect(200)).body.data;
      const reopened = (await get(device, peer).expect(200)).body.data;
      assert.equal(reopened.extendedGranted, true);
      assert.equal((await get(other).expect(200)).body.data.extendedGranted, false);
      const active = await foreground(device, reopened);
      for (const [date, label] of [['2026-11-03', '今年'], ['2025-12-25', '去年'], ['2024-04-01', '前年']]) {
        await prisma.ledgerEntry.create({ data: { id: ledgerId(), userId: actor.identity.userId,
          occurredOn: new Date(`${date}T00:00:00Z`), direction: 'expense', amountMinor: 100n,
          merchant: label, createdAt: clock.date, updatedAt: clock.date } });
      }
      const historical = await reader.prepare(device.identity, active, '去年支出', [], { startOn: '2025-12-01', endOn: '2025-12-31' });
      assert.deepEqual(historical.input.ledger.entries.map(row => row.merchant), ['去年']);
      const plain = await reader.prepare(device.identity, active, '本月花了多少', [
        { authorization: historical.authorization, question: '去年支出', answer: '去年支出为一元' },
      ]);
      assert.deepEqual(plain.input.ledger.entries.map(row => row.merchant), ['今年']);
      assert.deepEqual(plain.input.conversation.history, []);
      const recent = await reader.prepare(device.identity, active, '最近2笔账单', []);
      assert.deepEqual(recent.input.ledger.entries.map(row => row.merchant), ['去年', '今年']);
      const legacyActive = await foreground(actor, upgraded);
      await put(actor, 'foreground/years', { revision: legacyActive, years: [2025] }).expect(200);
      const legacyRequest = await reader.prepare(actor.identity, legacyActive, '去年支出', []);
      assert.deepEqual(legacyRequest.input.ledger.entries.map(row => row.merchant), ['去年', '今年']);
      const otherDevice = await reader.prepare(device.identity, active, '本年度账单', []);
      assert.deepEqual(otherDevice.input.ledger.entries.map(row => row.merchant), ['今年']);
      await put(actor, 'consent', { revision: upgraded.revision, granted: false }).expect(200);
      assert.equal((await get(device, peer).expect(200)).body.data.extendedGranted, false);
      await rejectsCode(reader.handoff(historical, () => assert.fail('撤回后不发送')), 'AI_CONSENT_REQUIRED');
      assert.equal((await consent(actor)).extendedGranted, false);
    });

    await check('小禾出站载荷局部遮盖登录邮箱、付款手机号、换行后的交易单号和登录令牌', async () => {
      const actor = await account('ai_redaction');
      const categoryId = ledgerId();
      const merchant = '青禾便利店，付款手机号：+8613800000000';
      const note = '晚餐，交易单号：\nTEST-ORDER-137，登录令牌：TEST-TOKEN-137';
      const entryId = ledgerId();
      await prisma.category.create({ data: { id: categoryId, userId: actor.identity.userId,
        direction: 'expense', name: '登录邮箱：fixture@example.test', icon: 'food' } });
      await prisma.ledgerEntry.create({ data: {
        id: entryId, userId: actor.identity.userId, categoryId, occurredOn: new Date('2026-11-03T00:00:00Z'),
        direction: 'expense', amountMinor: 1800n, merchant, note, createdAt: clock.date, updatedAt: clock.date,
      } });
      const active = await foreground(actor, await consent(actor));
      const prepared = await reader.prepare(actor.identity, active, '晚餐多少钱？', []);
      const seen = await reader.handoff(prepared, input => ({ response: Promise.resolve(input) }));
      assert.deepEqual(seen.ledger.entries, [{
        date: '2026-11-03', direction: 'expense', amount: '18.00', scene: null,
        category: '登录邮箱：[已遮盖]', merchant: '青禾便利店，付款手机号：[已遮盖]',
        note: '晚餐，交易单号：\n[已遮盖]，登录令牌：[已遮盖]',
      }]);
      const original = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: entryId }, select: { merchant: true, note: true } });
      assert.deepEqual(original, { merchant, note });
    });

    await check('小禾后台换新会话及北京时间跨年拒绝旧会话和旧历史', async () => {
      const oldRevision = foregroundRevision;
      const ended = (await put(owner, 'foreground/end', { revision: oldRevision }).expect(200)).body.data;
      assert.deepEqual(ended.foreground.additionalYears, []);
      foregroundRevision = await foreground(owner, ended);
      await put(owner, 'foreground/years', { revision: oldRevision, years: [2025] }).expect(409);
      await rejectsCode(reader.prepare(owner.identity, foregroundRevision, '旧历史', [
        { authorization: prior.authorization, question: '旧问题', answer: '旧答案' },
      ]), 'AI_AUTHORIZATION_CONFLICT');
      const before = await reader.prepare(owner.identity, foregroundRevision, '年末', []);
      clock.date = new Date('2026-12-31T16:00:00Z');
      try {
        await rejectsCode(reader.handoff(before, () => assert.fail('sent after year changed')), 'AI_AUTHORIZATION_CONFLICT');
        const newYear = await reader.prepare(owner.identity, foregroundRevision, '新年账本', []);
        assert.deepEqual(newYear.input.ledger.entries, []);
        assert.deepEqual(newYear.input.ledger.years, [2027]);
        await rejectsCode(reader.prepare(owner.identity, foregroundRevision, '继续旧年', [
          { authorization: before.authorization, question: '刚才', answer: '旧年' },
        ]), 'AI_YEARS_REQUIRED');
      } finally {
        clock.date = new Date('2026-11-20T02:00:00Z');
      }
    });

    await check('小禾进入后台时，结束和前台启动按两种提交顺序安全恢复', async () => {
      const actor = await account('ai_foreground_race');
      const state = await consent(actor);
      const closed = (await put(actor, 'foreground/end', { revision: state.foreground.revision }).expect(200)).body.data;
      const delayedOpen = await put(actor, 'foreground', {
        revision: state.foreground.revision, consentRevision: state.revision,
      }).expect(409);
      assert.equal(delayedOpen.body.error.code, 'AI_AUTHORIZATION_CONFLICT');
      const active = await foreground(actor, closed);
      const stale = await put(actor, 'foreground/end', { revision: closed.foreground.revision }).expect(409);
      assert.equal(stale.body.error.code, 'AI_AUTHORIZATION_CONFLICT');
      const current = (await get(actor).expect(200)).body.data.foreground;
      assert.equal(current.active, true);
      assert.equal(current.revision, active);
      const prepared = await reader.prepare(actor.identity, active, '账单', []);
      const ended = (await put(actor, 'foreground/end', { revision: current.revision }).expect(200)).body.data.foreground;
      assert.equal(ended.active, false);
      await rejectsCode(reader.handoff(prepared, () => assert.fail('sent after foreground end')), 'AI_AUTHORIZATION_CONFLICT');
    });

    await check('小禾另一实例撤权在先时拦住已读取但尚未交给传输的请求', async () => {
      const prepared = await reader.prepare(owner.identity, foregroundRevision, '账单', []);
      const acquired = gate();
      const release = gate();
      const write = peerAuth.write.bind(peerAuth);
      peerAuth.write = (identity, operate) => write(identity, async tx => {
        acquired.release();
        await release.ready;
        return operate(tx);
      });
      const revoke = put(ownerPeer, 'consent', { revision: ownerRevision, granted: false }, peer).then(result => result);
      try {
        await Promise.race([acquired.ready, revoke.then(() => assert.fail('revoke must hold lock'))]);
        const sent = rejectsCode(reader.handoff(prepared, () => assert.fail('sent despite revoke')), 'AI_CONSENT_REQUIRED');
        release.release();
        assert.equal((await revoke).status, 200);
        await sent;
      } finally {
        release.release();
        peerAuth.write = write;
      }
    });

    await check('小禾传输先发起时撤权仍能完成，迟到答复禁止结算', async () => {
      const state = await consent(owner);
      const active = await foreground(owner, state);
      const prepared = await reader.prepare(owner.identity, active, '账单', []);
      const handedOff = gate();
      const provider = gate();
      const pending = reader.handoff(prepared, () => {
        handedOff.release();
        return { response: provider.ready };
      });
      const snapshotTaken = gate();
      const finalize = gate();
      let resultCheck;
      try {
        await Promise.race([handedOff.ready, pending.then(() => assert.fail('transport unexpectedly finished'))]);
        resultCheck = rejectsCode(prisma.$transaction(async tx => {
          await tx.aiConsent.findUniqueOrThrow({ where: { userId: owner.identity.userId } });
          snapshotTaken.release();
          await finalize.ready;
          return reader.authorizeResult(tx, prepared.authorization);
        }, { isolationLevel: 'RepeatableRead' }), 'AI_CONSENT_REQUIRED');
        await Promise.race([snapshotTaken.ready, resultCheck.then(() => assert.fail('result checked too early'))]);
        await put(ownerPeer, 'consent', { revision: state.revision, granted: false }, peer)
          .timeout({ deadline: 3500 }).expect(200);
        finalize.release();
        await resultCheck;
      } finally {
        finalize.release();
        provider.release();
        await Promise.allSettled([pending, resultCheck]);
      }
    });

    await check('小禾收到未确认传输结果时不泄漏原始异常且不能重发原载荷', async () => {
      const state = await consent(other);
      const active = await foreground(other, state);
      const prepared = await reader.prepare(other.identity, active, '账单', []);
      await assert.rejects(reader.handoff(prepared, () => ({
        response: Promise.reject(new Error('synthetic sensitive provider fields')),
      })), error => error instanceof AiHandoffUnknown && !error.message.includes('synthetic'));
      await rejectsCode(reader.handoff(prepared, () => assert.fail('unknown result was resent')), 'AI_AUTHORIZATION_CONFLICT');
    });


    await check('小禾读取故障返回 503，旧会话注销后不可发送', async () => {
      const state = await consent(owner);
      const active = await foreground(owner, state);
      const database = first.get(AiReadPrismaService);
      const transaction = database.$transaction.bind(database);
      database.$transaction = () => Promise.reject(new Error('synthetic sensitive upstream fields'));
      try {
        await assert.rejects(reader.prepare(owner.identity, active, '账单', []), error =>
          error.getStatus() === 503 && !error.message.includes('synthetic'));
      } finally {
        database.$transaction = transaction;
      }
      const queued = await reader.prepare(owner.identity, active, '账单', []);
      await assert.rejects(reader.authorizeResult({
        $queryRaw: () => Promise.reject(new Error('synthetic sensitive result fields')),
      }, queued.authorization), error => error.getStatus() === 503 && !error.message.includes('synthetic'));
      await http.post('/auth/logout').set('Authorization', `Bearer ${owner.token}`).expect(200);
      await rejectsCode(reader.handoff(queued, () => assert.fail('sent after logout')), 'AUTHENTICATION_FAILED');
    });
  } finally {
    for (const app of apps.reverse()) await app.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
