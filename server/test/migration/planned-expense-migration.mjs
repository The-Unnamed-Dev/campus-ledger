import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { ledgerId, ledgerKey, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261126200000_planned_expenses';

// 迁移产出的四个结构：计划表、独立的提醒事件表、偏好提前量列、事件表的待确认索引。
// 每步都用来判断「中断后到哪了」。
const shapeOf = (instance, db) => instance.query(db, `
  SELECT
    (SELECT COUNT(*) FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=? AND TABLE_NAME='planned_expenses') AS hasTable,
    (SELECT COUNT(*) FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=? AND TABLE_NAME='planned_expense_reminder_events') AS hasEventTable,
    (SELECT COUNT(*) FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=? AND TABLE_NAME='reminder_preferences'
        AND COLUMN_NAME='planned_expense_lead_days') AS hasLeadDays,
    (SELECT COUNT(DISTINCT INDEX_NAME) FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA=? AND TABLE_NAME='planned_expense_reminder_events'
        AND INDEX_NAME='planned_expense_reminder_events_pending_idx') AS hasEventIndex
`, [db, db, db, db]).then(([row]) => [
  Number(row.hasTable), Number(row.hasEventTable), Number(row.hasLeadDays), Number(row.hasEventIndex),
]);

export async function plannedExpenseMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-planned-ddl-'));
  const source = join(root, 'prisma/migrations');
  const config = join(scratch, 'prisma.config.ts');
  const target = join(scratch, 'migrations');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const shape = (db) => shapeOf(instance, db);
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    // 只带早于本迁移的目录：晚于它的迁移依赖它建出的结构，隔离重放时尚未就绪。
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < migration) await cp(join(source, name), join(target, name), { recursive: true });
    }

    // 逐语句边界在十几条语句上要跑十几分钟。选取能覆盖「中断在最坏位置」的边界：
    // 两张建表之后，以及 ALTER 组真正执行完（EXECUTE）之后与其收尾（DEALLOCATE）之后。
    // 相邻两条 EXECUTE 会算出同一个「后一条之后」，用 Set 去重，避免同一边界跑两遍。
    const boundaries = new Set([0, 1, 2]);
    steps.forEach((statement, index) => {
      if (/^EXECUTE\s/i.test(statement)) {
        boundaries.add(index + 1);
        boundaries.add(index + 2);
      }
    });

    for (const boundary of boundaries) {
      const name = boundary === 0
        ? '计划支出迁移：带既有账户、分类与账目升级，重复部署保持数据和历史'
        : `计划支出迁移：第 ${boundary} 条 DDL 后失败，核对实际结构并向前恢复`;
      await check(name, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const baseline = await run();
        assert.equal(baseline.code, 0, baseline.output);
        const fixture = await seedLedgerHistory(instance, db);
        await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        const previous = await snapshotLedgerHistory(instance, db);
        const ledger = await instance.query(db, 'SELECT * FROM ledger_entries');
        assert.deepEqual(await shape(db), [0, 0, 0, 0]);

        // 参考库：同一份基线 + 只执行中断点之前的语句，用来核对「实际已执行到哪」。
        // 必须在写入候选迁移之前建，否则基线部署会把候选也跑掉。
        let reference;
        if (boundary > 0) {
          reference = await instance.createDatabase();
          const refEnv = { ...env, DATABASE_URL: instance.url(reference) };
          const refBaseline = await migrate({ root, config, env: refEnv });
          assert.equal(refBaseline.code, 0, refBaseline.output);
          for (const statement of steps.slice(0, boundary)) await instance.query(reference, statement);
        }

        await mkdir(dirname(candidate));
        try {
          if (boundary === 0) {
            await writeFile(candidate, sql);
            const upgraded = await run();
            assert.equal(upgraded.code, 0, upgraded.output);
            assert.deepEqual(await shape(db), [1, 1, 1, 1]);
          } else {
            const partial = [...steps.slice(0, boundary), 'INVALID_PLANNED_DDL', ...steps.slice(boundary)];
            await writeFile(candidate, partial.join(';\n') + ';\n');
            const failed = await run();
            assert.notEqual(failed.code, 0);
            // 中断点之后的结构不能出现：核对实际结构，而不是相信迁移表。
            assert.deepEqual(await shape(db), await shape(reference));
            const history = await instance.query(db, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [migration]);
            assert.equal(history.length, 1);
            assert.equal(history[0].finished_at, null);
            assert.equal(history[0].rolled_back_at, null);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            // 恢复方式按迁移自己的约定：每句都用 information_schema 探测过，重跑整份脚本即收敛。
            // 不拼接「剩余语句」，因为中断时 Prisma CLI 的会话变量已经随连接结束。
            for (const statement of steps) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0, resolved.output);
            assert.deepEqual(await shape(db), [1, 1, 1, 1]);
          }

          // 幂等重跑：再来一次部署既不改结构也不改历史。
          const before = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), before);
          assert.deepEqual(await shape(db), [1, 1, 1, 1]);

          // 既有账目一个字都不许动。
          assert.equal(await snapshotLedgerHistory(instance, db), previous);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), ledger);

          // 迁移链与 schema.prisma 必须一致，否则新列的默认值和可空性会和模型漂移。
          const shadow = await instance.createDatabase();
          const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) } });
          assert.equal(diff.code, 0, diff.output);
        } finally {
          assert.equal(dirname(dirname(candidate)), target);
          await rm(dirname(candidate), { recursive: true, force: true, maxRetries: 5 });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-planned-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * 迁移之后的行为面：旧版本代码继续读写、新结构按预期约束、回滚期间旧查询可用。
 * 单独一组，因为它验的是迁移后的兼容性而不是 DDL 本身。
 */
export async function plannedExpenseCompatibilityChecks({ root, instance, check }) {
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const fixture = await seedLedgerHistory(instance, db);
  const userId = fixture.userId;
  const id = () => ledgerId();

  await check('计划支出：默认状态与版本、旧版读写与新结构约束并存', async () => {
    // 旧版本服务只认识 #101 的偏好列，省略新列时不能报错；新列带数据库默认 3。
    await instance.query(db, `INSERT INTO reminder_preferences
      (user_id, daily_ledger_enabled, budget_enabled, subscription_enabled, planned_expense_enabled, version)
      VALUES (?,0,1,1,1,0)`, [userId]);
    const [preference] = await instance.query(db,
      'SELECT planned_expense_lead_days FROM reminder_preferences WHERE user_id=?', [userId]);
    assert.equal(preference.planned_expense_lead_days, 3);
    // 旧版本只读写 reminder_events：表结构必须保持原样，不能被 #104 改动。
    const eventId = id();
    await instance.query(db, `INSERT INTO reminder_events
      (id,user_id,reminder_group,source_key_hash,title,detail,created_at)
      VALUES (?,?,'week_budget',?,?,?,NOW(3))`, [eventId, userId, 'a'.repeat(64), '本周达到 80%', '11 月 23 日至 29 日']);
    assert.equal((await instance.query(db, 'SELECT id FROM reminder_events WHERE id=?', [eventId])).length, 1);
    assert.equal(Number((await instance.query(db, `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='reminder_events'
        AND COLUMN_NAME='planned_expense_id'`))[0].n), 0);

    // 新表默认值：status=planned、version=1；updated_at 由写入方给出（与 subscriptions 一致）。
    const plannedId = id();
    await instance.query(db, `INSERT INTO planned_expenses
      (id,user_id,name,amount_minor,planned_on,updated_at) VALUES (?,?,'手办',29900,'2026-11-28',NOW(3))`, [plannedId, userId]);
    const [planned] = await instance.query(db,
      'SELECT status,version,converted_entry_id,created_at,updated_at FROM planned_expenses WHERE id=?', [plannedId]);
    assert.equal(planned.status, 'planned');
    assert.equal(planned.version, 1);
    assert.equal(planned.converted_entry_id, null);
    assert.ok(planned.created_at instanceof Date);
    assert.ok(planned.updated_at instanceof Date);

    // 状态枚举之外的值必须被拒绝，否则 App 会拿到无法渲染的状态。
    await assert.rejects(instance.query(db, `UPDATE planned_expenses SET status='archived' WHERE id=?`, [plannedId]),
      (error) => error.errno === 1265 || error.errno === 3819);

    // 事件表的默认值与唯一键：同期次只能有一条，confirmed_at 默认空。
    const plannedEventId = id();
    await instance.query(db, `INSERT INTO planned_expense_reminder_events
      (id,user_id,planned_expense_id,period_on,title,detail) VALUES (?,?,?,'2026-11-28','手办将在 2026-11-28 支出 ¥299.00','还有 0 天')`,
    [plannedEventId, userId, plannedId]);
    const [plannedEvent] = await instance.query(db,
      'SELECT confirmed_at FROM planned_expense_reminder_events WHERE id=?', [plannedEventId]);
    assert.equal(plannedEvent.confirmed_at, null);
    await assert.rejects(instance.query(db, `INSERT INTO planned_expense_reminder_events
      (id,user_id,planned_expense_id,period_on,title,detail) VALUES (?,?,?,'2026-11-28','重复期次','x')`,
    [id(), userId, plannedId]), (error) => error.errno === 1062);

    // 用户删除级联到计划，不会留下孤儿行。用一个没有分类/账目的干净账号，
    // 避免被 categories 的 ON DELETE RESTRICT 挡住而混淆结论。
    const cascadeUser = id();
    await instance.query(db, 'INSERT INTO users (id,account,password_hash) VALUES (?,?,?)',
      [cascadeUser, `cascade_${cascadeUser.slice(0, 8)}`, 'fixture-hash']);
    const cascadePlan = id();
    await instance.query(db, `INSERT INTO planned_expenses
      (id,user_id,name,amount_minor,planned_on,updated_at) VALUES (?,?,'教材',5990,'2026-11-30',NOW(3))`,
    [cascadePlan, cascadeUser]);
    await instance.query(db, 'DELETE FROM users WHERE id=?', [cascadeUser]);
    assert.equal((await instance.query(db, 'SELECT id FROM planned_expenses WHERE id=?', [cascadePlan])).length, 0);
    assert.equal((await instance.query(db, 'SELECT id FROM planned_expenses WHERE id=?', [plannedId])).length, 1);
  });

  await check('计划支出：回滚保留数据并回退服务，旧版可编辑删除已转换账目后再切回', async () => {
    const rollbackDb = await instance.createDatabase();
    const rollbackEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(rollbackDb) };
    delete rollbackEnv.MIGRATION_DATABASE_URL;
    delete rollbackEnv.SHADOW_DATABASE_URL;
    assert.equal((await migrate({ root, env: rollbackEnv })).code, 0);
    const fixture = await seedLedgerHistory(instance, rollbackDb);
    const owner = fixture.userId;

    // 新版本已经产生的数据：一条已转换计划、它关联的账目、一条已确认提醒、一个提前量。
    const planId = id();
    const entryId = id();
    await instance.query(rollbackDb, `INSERT INTO planned_expenses
      (id,user_id,name,amount_minor,planned_on,status,converted_entry_id,converted_at,version,
       create_request_hash,updated_at)
      VALUES (?,?,'手办',32000,'2026-11-29','converted',?,NOW(3),3,?,NOW(3))`,
    [planId, owner, entryId, 'c'.repeat(64)]);
    await instance.query(rollbackDb, `INSERT INTO ledger_entries
      (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
      VALUES (?,?,32000,'expense',?,'2026-11-29',?,?)`,
    [entryId, owner, fixture.categoryId, fixture.now, fixture.now]);
    const eventId = id();
    await instance.query(rollbackDb, `INSERT INTO planned_expense_reminder_events
      (id,user_id,planned_expense_id,period_on,title,detail,confirmed_at,created_at)
      VALUES (?,?,?,'2026-11-29','「手办」今天计划支出 ¥320.00','已确认',NOW(3),NOW(3))`,
    [eventId, owner, planId]);
    await instance.query(rollbackDb, `INSERT INTO reminder_preferences
      (user_id, daily_ledger_enabled, budget_enabled, subscription_enabled, planned_expense_enabled,
       planned_expense_lead_days, version) VALUES (?,1,1,1,1,5,1)`, [owner]);

    // 回滚 = 只切回旧服务：不删表、不删列、不改数据（Spec 13 §8.4）。
    // 旧版本只读写 #103 之前的表，这里按它的写入路径编辑再删除那笔已转换账目。
    await instance.query(rollbackDb, `UPDATE ledger_entries SET amount_minor=31000, version=version+1,
      updated_at=NOW(3) WHERE id=? AND user_id=?`, [entryId, owner]);
    await instance.query(rollbackDb, `INSERT INTO ledger_audits
      (id,user_id,entry_id,operation,source,created_at) VALUES (?,?,?,'edit','manual',NOW(3))`,
    [id(), owner, entryId]);
    const [edited] = await instance.query(rollbackDb,
      'SELECT amount_minor, version FROM ledger_entries WHERE id=?', [entryId]);
    assert.equal(Number(edited.version), 2);

    // 计划里存的是账目 ID 的历史关联，不能变成外键挡住删除。
    const tombstone = id();
    await instance.query(rollbackDb, `INSERT INTO ledger_tombstones
      (id,user_id,original_entry_id,deleted_at) VALUES (?,?,?,NOW(3))`, [tombstone, owner, entryId]);
    await instance.query(rollbackDb, `UPDATE ledger_audits SET entry_id=NULL, tombstone_id=? WHERE entry_id=?`,
      [tombstone, entryId]);
    await instance.query(rollbackDb, 'DELETE FROM ledger_entries WHERE id=? AND user_id=?', [entryId, owner]);
    assert.equal((await instance.query(rollbackDb, 'SELECT id FROM ledger_entries')).length, 0);
    const [afterDelete] = await instance.query(rollbackDb,
      'SELECT status, converted_entry_id FROM planned_expenses WHERE id=? AND user_id=?', [planId, owner]);
    assert.equal(afterDelete.status, 'converted');
    assert.equal(afterDelete.converted_entry_id, entryId);

    // 旧服务期间照常读写既有提醒表，新表对它是不可见的。
    const legacyId = id();
    await instance.query(rollbackDb, `INSERT INTO reminder_events
      (id,user_id,reminder_group,source_key_hash,title,detail,created_at)
      VALUES (?,?,'month_budget',?,?,?,NOW(3))`,
    [legacyId, owner, 'b'.repeat(64), '本月达到 100%', '11 月预算']);
    assert.equal((await instance.query(rollbackDb, 'SELECT id FROM reminder_events WHERE id=?', [legacyId])).length, 1);

    // 切回新版：重跑部署必须是 no-op，结构与保留的数据都还在。
    const before = await instance.query(rollbackDb, 'SELECT * FROM _prisma_migrations ORDER BY id');
    const rerun = migrate({ root, env: rollbackEnv });
    assert.equal((await rerun).code, 0);
    assert.deepEqual(await instance.query(rollbackDb, 'SELECT * FROM _prisma_migrations ORDER BY id'), before);
    // shape 现在是「计划表 + 提前量列 + 事件表 + 事件索引」四项齐备。
    assert.deepEqual(await shapeOf(instance, rollbackDb), [1, 1, 1, 1]);
    assert.equal((await instance.query(rollbackDb,
      'SELECT id FROM planned_expenses WHERE id=? AND user_id=?', [planId, owner])).length, 1);
    assert.equal((await instance.query(rollbackDb,
      'SELECT id FROM planned_expense_reminder_events WHERE id=?', [eventId])).length, 1);
    const [kept] = await instance.query(rollbackDb,
      'SELECT planned_expense_lead_days FROM reminder_preferences WHERE user_id=?', [owner]);
    assert.equal(kept.planned_expense_lead_days, 5);
  });
}

/**
 * 真实 MySQL 上的接口行为：并发、版本、预算联动、转换与提醒。
 * 单测里的 Prisma 是内存替身，证明不了事务边界与真实聚合，因此在这里再验一遍。
 */
export async function withPlannedExpenseApi({ root, instance }, run) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { REMINDER_CLOCK } = await code('reminders/reminders.service.js');
  const { SUBSCRIPTION_CLOCK } = await code('subscriptions/subscriptions.service.js');

  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const runtime = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), IMPORT_CONFIRM_ENABLED: 'true',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
  };
  const previous = Object.fromEntries(Object.keys(runtime).map((key) => [key, process.env[key]]));
  Object.assign(process.env, runtime);
  // 北京时间 2026-11-27 12:00：计划日 11-29 落在默认 3 天窗口内。
  const clock = { now: new Date('2026-11-27T04:00:00.000Z') };
  const day = (offset) => new Date(Date.parse('2026-11-27T00:00:00.000Z') + offset * 86_400_000).toISOString().slice(0, 10);
  let app;
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) })
      .overrideProvider(REMINDER_CLOCK).useValue(() => clock.now)
      .overrideProvider(SUBSCRIPTION_CLOCK).useValue(() => clock.now)
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true, installmentsEnabled: true })
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
    const api = request(app.getHttpServer());
    const password = 'test-only planned fixture';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['planned_owner', 'planned_peer'].map((account) => ({ id: ledgerId(), account, passwordHash }));
    await app.get(PrismaService).user.createMany({ data: users });
    const tokens = [];
    for (const { account } of users) {
      const login = await api.post('/auth/login').set('Idempotency-Key', ledgerKey()).send({ account, password }).expect(200);
      tokens.push(login.body.data.token);
    }
    const auth = (owner = 0) => ({ Authorization: `Bearer ${tokens[owner]}` });
    await run({ api, auth, users, db, day });
  } finally {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function plannedExpenseHttpChecks({ root, instance, check }) {
  await withPlannedExpenseApi({ root, instance }, async ({ api, auth, users, db, day }) => {
    const newId = () => ledgerId();
    const create = (body, owner = 0) => api.post('/planned-expenses').set(auth(owner)).send(body);
    const list = async (owner = 0) => (await api.get('/planned-expenses').set(auth(owner)).expect(200)).body.data.items;
    const patch = (id, body, owner = 0) => api.patch(`/planned-expenses/${id}`).set(auth(owner)).send(body);
    const cancel = (id, version, owner = 0) => api.delete(`/planned-expenses/${id}`)
      .set(auth(owner)).set('x-planned-expense-version', String(version));
    const convert = (id, body, owner = 0) => api.post(`/planned-expenses/${id}/convert`).set(auth(owner)).send(body);
    const monthStart = '2026-11-01';
    const setBudget = (amount, expectedVersion = 0) => api.put('/budgets').set(auth())
      .set('Idempotency-Key', ledgerKey()).send({ period: 'month', start: monthStart, amount, expectedVersion });
    const progress = async (withPlanned) => {
      const call = api.get(`/budgets?period=month&start=${monthStart}`).set(auth());
      const response = await (withPlanned ? call.set('x-budget-include-planned', 'true') : call).expect(200);
      return response.body.data.progress;
    };
    const pending = async () => (await api.get('/reminders/pending').set(auth()).expect(200)).body.data.groups;
    const plannedGroup = async () => (await pending()).find(({ group }) => group === 'planned_expense')?.items ?? [];

    await setBudget('1500.00').expect(200);

    await check('计划支出：创建幂等、列表排序与归属隔离', async () => {
      const first = { id: newId(), name: '手办', amount: '299.00', plannedOn: day(1) };
      const created = await create(first).expect(201);
      assert.equal(created.body.data.status, 'planned');
      assert.equal(created.body.data.version, 1);
      assert.equal(created.body.data.amount, '299.00');
      // 同载荷重放返回首次快照，不新增行。
      const replay = await create(first).expect(200);
      assert.deepEqual(replay.body.data, created.body.data);
      // 同 ID 异载荷冲突，避免客户端复用 ID 覆盖别人的计划。
      const conflict = await create({ ...first, amount: '399.00' }).expect(409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

      const later = await create({ id: newId(), name: '教材', amount: '59.90', plannedOn: day(2) }).expect(201);
      const sameDay = await create({ id: newId(), name: '社团费', amount: '20.00', plannedOn: day(2) }).expect(201);
      const items = await list();
      assert.deepEqual(items.map((item) => item.name), ['手办', '教材', '社团费']);
      assert.equal(items[0].id, created.body.data.id);
      assert.equal(items[2].id, sameDay.body.data.id);

      // 他人看不见、也改不动，且与不存在同样是 404。
      assert.deepEqual(await list(1), []);
      await patch(first.id, { version: 1, name: '别人的' }, 1).expect(404);
      await cancel(first.id, 1, 1).expect(404);
      await convert(first.id, { version: 1 }, 1).expect(404);
      assert.equal(later.body.data.name, '教材');
    });

    await check('计划支出：版本冲突、改期重算占用、取消终态与过期空 PATCH', async () => {
      const items = await list();
      const target = items.find((item) => item.name === '教材');
      const before = await progress(true);
      assert.equal(before.allocation.planned, '378.90');

      // 改金额后占用按新值计算，null 可以清空备注与分类。
      const updated = await patch(target.id, { version: target.version, amount: '88.00', note: null }).expect(200);
      assert.equal(updated.body.data.amount, '88.00');
      assert.equal(updated.body.data.note, null);
      assert.equal(updated.body.data.version, target.version + 1);
      assert.equal((await progress(true)).allocation.planned, '407.00');

      // 拿着旧版本再提交：不能覆盖刚写下的新状态。
      const stale = await patch(target.id, { version: target.version, amount: '77.00' }).expect(409);
      assert.equal(stale.body.error.code, 'PLANNED_EXPENSE_VERSION_CONFLICT');
      // 过期版本的空 PATCH 同样是冲突，不能被当成「无事可做」放行。
      const staleEmpty = await patch(target.id, { version: target.version }).expect(409);
      assert.equal(staleEmpty.body.error.code, 'PLANNED_EXPENSE_VERSION_CONFLICT');

      // 跨月改期：11 月释放，12 月计入。
      const moved = await patch(target.id, { version: updated.body.data.version, plannedOn: '2026-12-03' }).expect(200);
      assert.equal((await progress(true)).allocation.planned, '319.00');
      await patch(target.id, { version: moved.body.data.version, plannedOn: day(1) }).expect(200);
      assert.equal((await progress(true)).allocation.planned, '407.00');

      // 取消：即时释放占用，重复取消幂等且返回同一版本。
      const cancelTarget = await create({ id: newId(), name: '待取消', amount: '20.00', plannedOn: day(1) }).expect(201);
      assert.equal((await progress(true)).allocation.planned, '427.00');
      const canceled = await cancel(cancelTarget.body.data.id, cancelTarget.body.data.version).expect(200);
      assert.deepEqual(canceled.body.data, { canceled: true, version: cancelTarget.body.data.version + 1 });
      assert.equal((await progress(true)).allocation.planned, '407.00');
      const again = await cancel(cancelTarget.body.data.id, cancelTarget.body.data.version).expect(200);
      assert.equal(again.body.data.canceled, true);

      // 取消是终态：不能再改、不能再转换，也没有恢复入口（Spec 13 §5）。
      const editedAfterCancel = await patch(cancelTarget.body.data.id, { version: canceled.body.data.version }).expect(409);
      assert.equal(editedAfterCancel.body.error.code, 'PLANNED_EXPENSE_STATE_CONFLICT');
      const convertAfterCancel = await convert(cancelTarget.body.data.id, { version: canceled.body.data.version }).expect(409);
      assert.equal(convertAfterCancel.body.error.code, 'PLANNED_EXPENSE_STATE_CONFLICT');
      await api.post(`/planned-expenses/${cancelTarget.body.data.id}/restore`)
        .set(auth()).set('x-planned-expense-version', String(canceled.body.data.version)).expect(404);
    });

    await check('计划 ID 按账号唯一，创建重放返回首次快照', async () => {
      const shared = { id: newId(), name: '同名', amount: '1.00', plannedOn: '2026-12-20' };
      await create(shared, 0).expect(201);
      // 另一个账号可以用同一个 ID：唯一性是 (账号, ID) 而不是全局 ID。
      await create(shared, 1).expect(201);
      assert.equal((await instance.query(db, 'SELECT id FROM planned_expenses WHERE id=?', [shared.id])).length, 2);

      // 创建后改金额，再重放创建：仍然返回首次快照，不是当前值。
      const first = await create({ id: newId(), name: '快照', amount: '5.00', plannedOn: '2026-12-20' }).expect(201);
      await patch(first.body.data.id, { version: 1, amount: '6.00' }).expect(200);
      const replay = await create({ id: first.body.data.id, name: '快照', amount: '5.00', plannedOn: '2026-12-20' })
        .expect(200);
      assert.deepEqual(replay.body.data, first.body.data);
    });

    await check('预算占用：只有带请求头的月查询返回 allocation', async () => {
      const plain = await progress(false);
      assert.equal(plain.allocation, undefined);
      assert.equal(plain.spent, '0.00');
      assert.equal(plain.ratioBps, 0);
      const withPlanned = await progress(true);
      assert.equal(withPlanned.spent, '0.00');
      assert.equal(withPlanned.allocation.planned, '407.00');
      // 占用 407.00 / 1500.00 = 2713 bps；顶层仍是实际支出口径。
      assert.equal(withPlanned.allocation.ratioBps, 2713);
      assert.equal(withPlanned.ratioBps, 0);
      // 周查询即使带请求头也不返回 allocation（周预算不含计划占用）。
      const week = await api.get('/budgets?period=week&start=2026-11-23')
        .set(auth()).set('x-budget-include-planned', 'true').expect(200);
      assert.equal(week.body.data.progress.allocation, undefined);

      // 金额精度：最小单位 0.01 元进入占用、取消后精确退出，不因浮点或取整丢分。
      const cent = await create({ id: newId(), name: '一分钱', amount: '0.01', plannedOn: day(2) }).expect(201);
      assert.equal((await progress(true)).allocation.planned, '407.01');
      await cancel(cent.body.data.id, cent.body.data.version).expect(200);
      assert.equal((await progress(true)).allocation.planned, '407.00');
    });

    await check('转换：单事务入账、指纹重放、账目被改不改写回执、删账后不可重建', async () => {
      const items = await list();
      const target = items.find((item) => item.name === '手办');
      const result = await convert(target.id, { version: target.version }).expect(200);
      assert.equal(result.body.data.planned.status, 'converted');
      assert.equal(result.body.data.entry.amount, '299.00');
      assert.equal(result.body.data.entry.direction, 'expense');
      assert.equal(result.body.data.entry.occurredOn, day(1));
      assert.equal(result.body.data.planned.convertedEntryId, result.body.data.entry.id);
      // 计划行保留原预计金额与日期（§4.1）。
      assert.equal(result.body.data.planned.amount, '299.00');
      assert.equal(result.body.data.planned.plannedOn, day(1));

      const after = await progress(true);
      assert.equal(after.spent, '299.00');
      assert.equal(after.allocation.planned, '108.00');
      assert.equal(after.ratioBps, 1993);

      // 同载荷重放：返回原回执里的同一笔账目。
      const replay = await convert(target.id, { version: target.version }).expect(200);
      assert.equal(replay.body.data.entry.id, result.body.data.entry.id);
      assert.equal(replay.body.data.entry.amount, '299.00');
      // 换金额重放：异载荷冲突，不受后来版本影响。
      const conflict = await convert(target.id, { version: target.version, amount: '298.00' }).expect(409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      // 省略与显式清空的差异同样算异载荷。
      const cleared = await convert(target.id, { version: target.version, note: null }).expect(409);
      assert.equal(cleared.body.error.code, 'IDEMPOTENCY_CONFLICT');
      const entries = await instance.query(db,
        'SELECT id FROM ledger_entries WHERE user_id=? AND amount_minor=29900', [users[0].id]);
      assert.equal(entries.length, 1);

      // 已转换的计划不能再取消，也不能再编辑。
      const [converted] = (await list()).filter((item) => item.id === target.id);
      await cancel(target.id, converted.version).expect(409);
      const edited = await patch(target.id, { version: converted.version }).expect(409);
      assert.equal(edited.body.error.code, 'PLANNED_EXPENSE_STATE_CONFLICT');

      // 账目被旧服务改写后重放：仍返回首次入账回执，不是改写后的金额。
      await instance.query(db, `UPDATE ledger_entries SET amount_minor=25000, version=version+1
        WHERE id=?`, [result.body.data.entry.id]);
      const afterEdit = await convert(target.id, { version: target.version }).expect(200);
      assert.equal(afterEdit.body.data.entry.amount, '299.00');

      // 账目被删后重放：结果不可安全重建，要求客户端停止自动重试并核对账目。
      await api.delete(`/ledger/entries/${result.body.data.entry.id}`).set(auth())
        .set('Idempotency-Key', ledgerKey()).set('x-ledger-version', '2').expect(200);
      const gone = await convert(target.id, { version: target.version }).expect(409);
      assert.equal(gone.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      // 计划保留历史账目 ID，不被外键挡住（§4.4）。
      const [kept] = await instance.query(db,
        'SELECT converted_entry_id FROM planned_expenses WHERE user_id=? AND id=?', [users[0].id, target.id]);
      assert.equal(kept.converted_entry_id, result.body.data.entry.id);
    });

    await check('转换失败注入：最后一步失败整笔回滚，重试后只入账一次', async () => {
      const plan = await create({ id: newId(), name: '注入', amount: '1.00', plannedOn: '2026-12-20' }).expect(201);
      // 账目写入之后、计划终态更新之前失败：单条 IF 语句的触发器，避免 BEGIN/END。
      await instance.query(db, `CREATE TRIGGER planned_expense_convert_inject
        BEFORE UPDATE ON planned_expenses FOR EACH ROW
        IF NEW.status = 'converted' AND OLD.status <> 'converted' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected convert failure';
        END IF`);
      try {
        await convert(plan.body.data.id, { version: 1 }).expect(503);
      } finally {
        await instance.query(db, 'DROP TRIGGER IF EXISTS planned_expense_convert_inject');
      }
      // 整笔回滚：没有账目、计划仍占用预算、版本也没被推进。
      const leaked = await instance.query(db,
        'SELECT id FROM ledger_entries WHERE user_id=? AND amount_minor=100', [users[0].id]);
      assert.equal(leaked.length, 0);
      const [row] = await instance.query(db,
        'SELECT status, version, converted_entry_id FROM planned_expenses WHERE user_id=? AND id=?',
        [users[0].id, plan.body.data.id]);
      assert.equal(row.status, 'planned');
      assert.equal(Number(row.version), 1);
      assert.equal(row.converted_entry_id, null);

      // 原版本原载荷重试：收敛到一次成功入账。
      const retried = await convert(plan.body.data.id, { version: 1 }).expect(200);
      assert.equal(retried.body.data.planned.status, 'converted');
      assert.equal(retried.body.data.entry.occurredOn, '2026-12-20');
      const entries = await instance.query(db,
        'SELECT id FROM ledger_entries WHERE user_id=? AND amount_minor=100', [users[0].id]);
      assert.equal(entries.length, 1);
    });

    await check('提醒：评估入队、确认只结束提醒、取消与改期撤回旧期次', async () => {
      const evaluate = () => api.post('/reminders/planned-expenses/evaluate').set(auth()).expect(200);
      // 仍在窗口内的计划会生成待确认项；已转换的不再出现。
      await evaluate();
      const items = await plannedGroup();
      const titles = items.map((item) => item.title).join('|');
      assert.equal(items.length, 2);
      assert.match(titles, /社团费/);
      assert.match(titles, /教材/);
      assert.ok(!titles.includes('手办'), '已转换的计划不应再提醒');

      // 未确认就中断（App 被杀或断网）后再次评估、重新读取：同一期次不重复入队，
      // 仍保持待确认，不会因为没点「确认」而丢提醒，也不会自己结束。
      await evaluate();
      const afterRestart = await plannedGroup();
      assert.deepEqual(afterRestart.map((item) => item.id).sort(), items.map((item) => item.id).sort());

      // 确认只结束提醒，计划本身不变。
      await api.put('/reminders/groups/planned_expense/confirmation').set(auth())
        .send({ ids: items.map((item) => item.id) }).expect(200);
      assert.equal((await plannedGroup()).length, 0);
      assert.equal((await list()).filter((item) => item.name === '社团费').length, 1);

      // 改期后旧期次撤回、新期次入队。
      const club = (await list()).find((item) => item.name === '社团费');
      const moved = await patch(club.id, { version: club.version, plannedOn: day(1) }).expect(200);
      await evaluate();
      const afterMove = await plannedGroup();
      assert.equal(afterMove.length, 1);
      assert.ok(afterMove[0].title.includes(day(1)));

      // 取消计划后未确认的提醒被撤回。
      await cancel(club.id, moved.body.data.version).expect(200);
      await evaluate();
      assert.equal((await plannedGroup()).length, 0);
    });

    await check('并发：同载荷只写一次，异载荷冲突，跨实例条件更新只成功一次', async () => {
      const body = { id: newId(), name: '并发', amount: '10.00', plannedOn: day(1) };
      const responses = await Promise.all([create(body), create(body), create(body)]);
      const codes = responses.map((response) => response.status).sort();
      assert.deepEqual(codes, [200, 200, 201]);
      const ids = new Set(responses.map((response) => response.body.data.id));
      assert.equal(ids.size, 1);
      assert.equal((await instance.query(db, 'SELECT id FROM planned_expenses WHERE id=?', [body.id])).length, 1);

      // 同一版本被两端同时改：只能有一个成功，另一个拿到版本冲突。
      const [current] = (await list()).filter((item) => item.id === body.id);
      const raced = await Promise.all([
        patch(body.id, { version: current.version, amount: '11.00' }),
        patch(body.id, { version: current.version, amount: '12.00' }),
      ]);
      const statuses = raced.map((response) => response.status).sort();
      assert.deepEqual(statuses, [200, 409]);
      const [stored] = await instance.query(db, 'SELECT amount_minor, version FROM planned_expenses WHERE id=?', [body.id]);
      assert.equal(Number(stored.version), current.version + 1);
      assert.ok(['1100', '1200'].includes(String(stored.amount_minor)));
    });

    await check('并发：取消与转换互斥，账目与计划终态一致', async () => {
      const plan = await create({ id: newId(), name: '互斥', amount: '7.77', plannedOn: '2026-12-21' }).expect(201);
      const version = plan.body.data.version;
      const [canceled, converted] = await Promise.all([
        cancel(plan.body.data.id, version),
        convert(plan.body.data.id, { version }),
      ]);
      // 同一行同一版本，两个操作只能有一个赢。
      assert.deepEqual([canceled.status, converted.status].sort(), [200, 409]);

      const [row] = await instance.query(db,
        'SELECT status, converted_entry_id FROM planned_expenses WHERE user_id=? AND id=?',
        [users[0].id, plan.body.data.id]);
      const entries = await instance.query(db,
        'SELECT id FROM ledger_entries WHERE user_id=? AND amount_minor=777', [users[0].id]);
      if (row.status === 'converted') {
        assert.equal(entries.length, 1, '转换赢了就必须有且只有一笔账目');
        assert.equal(row.converted_entry_id, entries[0].id);
      } else {
        assert.equal(row.status, 'canceled');
        assert.equal(entries.length, 0, '取消赢了就不能留下账目');
        assert.equal(row.converted_entry_id, null);
      }
    });

    await check('管理列表分页：终态计划再多也能继续读到新计划', async () => {
      const before = await list();
      const first = await api.get('/planned-expenses?limit=2').set(auth()).expect(200);
      assert.equal(first.body.data.items.length, 2);
      assert.ok(first.body.data.nextCursor, '还有下一页时必须给出游标');
      const seen = [...first.body.data.items];
      let cursor = first.body.data.nextCursor;
      for (let page = 0; page < 20 && cursor; page += 1) {
        const next = await api.get(`/planned-expenses?limit=2&cursor=${encodeURIComponent(cursor)}`)
          .set(auth()).expect(200);
        seen.push(...next.body.data.items);
        cursor = next.body.data.nextCursor;
      }
      assert.equal(seen.length, before.length, '分页必须覆盖全部计划，不能少也不能重复');
      assert.deepEqual(seen.map((item) => item.id), before.map((item) => item.id));
    });
  });
}
