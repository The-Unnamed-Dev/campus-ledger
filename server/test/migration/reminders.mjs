import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { ledgerId, ledgerKey, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';
import { reminderTriggerChecks } from './reminder-triggers.mjs';

const migration = '20261123120000_reminder_settings';

export async function reminderMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-reminders-ddl-'));
  const source = join(root, 'prisma/migrations');
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const reminderTables = (db) => instance.query(db, "SHOW TABLES LIKE 'reminder_%'");
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      // 只复制早于 reminder_settings 的迁移：晚于它的订阅、小禾对话等迁移依赖本迁移
      // 建出的 reminder_preferences / reminder_events，隔离重放时这些表尚不存在。
      if (name === 'migration_lock.toml' || name < migration) await cp(join(source, name), join(target, name), { recursive: true });
    }
    for (const boundary of [0, ...statements.map((_, index) => index + 1)]) {
      await check(boundary === 0 ? '提醒表随既有账号与账目升级，重复部署不变' :
        `提醒迁移在第 ${boundary} 条 DDL 后失败并从实际结构恢复`, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        const run = () => migrate({ root, config, env });
        const baseline = await run();
        assert.equal(baseline.code, 0, baseline.output);
        const fixture = await seedLedgerHistory(instance, db);
        await instance.query(db, `INSERT INTO ledger_entries
          (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        const history = await snapshotLedgerHistory(instance, db);
        const entries = await instance.query(db, 'SELECT * FROM ledger_entries');
        assert.equal((await reminderTables(db)).length, 0);

        await mkdir(dirname(candidate));
        try {
          if (boundary === 0) {
            await writeFile(candidate, sql);
            const upgraded = await run();
            assert.equal(upgraded.code, 0, upgraded.output);
          } else {
            const partial = [...statements.slice(0, boundary), 'INVALID_REMINDER_DDL', ...statements.slice(boundary)];
            await writeFile(candidate, partial.join(';\n') + ';\n');
            assert.notEqual((await run()).code, 0);
            assert.equal((await reminderTables(db)).length, boundary);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            for (const statement of statements.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0, resolved.output);
          }
          assert.equal((await reminderTables(db)).length, 3);
          for (const statement of statements) await instance.query(db, statement);
          assert.equal((await run()).code, 0);
          assert.equal(await snapshotLedgerHistory(instance, db), history);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), entries);
        } finally {
          await rm(candidate);
          await rmdir(dirname(candidate));
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-reminders-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

const deferralMigration = '20261218220000_reminder_event_deferrals';

const eventTables = ['reminder_events', 'subscription_reminder_events', 'planned_expense_reminder_events'];
const deferralColumns = (instance, db) => instance.query(db, `
  SELECT TABLE_NAME AS tableName, COLUMN_TYPE AS columnType, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS fallback
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'deferred_day'
    AND TABLE_NAME IN ('reminder_events', 'subscription_reminder_events', 'planned_expense_reminder_events')
  ORDER BY TABLE_NAME
`, [db]).then((rows) => rows.map(({ tableName, columnType, nullable, fallback }) => {
  assert.deepEqual([columnType, nullable, fallback], ['char(10)', 'YES', null]);
  return tableName;
}));

export async function reminderEventDeferralMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-reminder-deferrals-ddl-'));
  const source = join(root, 'prisma/migrations');
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, deferralMigration, 'migration.sql');
  const sql = await readFile(join(source, deferralMigration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  try {
    const boundaries = steps.flatMap((statement, index) => /^EXECUTE\s/i.test(statement) ? [index + 1] : []);
    assert.equal(boundaries.length, eventTables.length);
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < deferralMigration) {
        await cp(join(source, name), join(target, name), { recursive: true });
      }
    }

    for (const [completed, boundary] of [0, ...boundaries].entries()) {
      await check(boundary === 0
        ? '条目推迟迁移：带既有提醒与推迟记录升级，可安全重跑并保持旧写入兼容'
        : `条目推迟迁移：第 ${boundary} 条语句后失败，核对列状态并向前恢复`, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const baseline = await run();
        assert.equal(baseline.code, 0, baseline.output);

        const userId = ledgerId();
        const subId = ledgerId();
        const planId = ledgerId();
        const legacyEventId = ledgerId();
        const subEventId = ledgerId();
        const planEventId = ledgerId();
        await instance.query(db, 'INSERT INTO users (id, account, password_hash) VALUES (?, ?, ?)',
          [userId, `defer_${userId.slice(0, 8)}`, 'fixture-hash']);
        await instance.query(db, `INSERT INTO reminder_events
          (id, user_id, reminder_group, source_key_hash, title, detail, budget_percent, created_at)
          VALUES (?, ?, 'week_budget', ?, '周预算达到 80%', '存量预警', 80, NOW(3))`,
        [legacyEventId, userId, 'a'.repeat(64)]);
        await instance.query(db, `INSERT INTO subscriptions
          (id, user_id, name, amount_minor, cycle, next_renewal_on, version, updated_at)
          VALUES (?, ?, '存量会员', 1500, 'monthly', '2026-12-10', 1, NOW(3))`,
        [subId, userId]);
        await instance.query(db, `INSERT INTO subscription_reminder_events
          (id, user_id, subscription_id, period_on, title, detail)
          VALUES (?, ?, ?, '2026-12-10', '存量会员 将于 2026-12-10 续费', '存量续费')`,
        [subEventId, userId, subId]);
        await instance.query(db, `INSERT INTO planned_expenses
          (id, user_id, name, amount_minor, planned_on, updated_at)
          VALUES (?, ?, '存量计划', 29900, '2026-12-10', NOW(3))`,
        [planId, userId]);
        await instance.query(db, `INSERT INTO planned_expense_reminder_events
          (id, user_id, planned_expense_id, period_on, title, detail)
          VALUES (?, ?, ?, '2026-12-10', '存量计划提醒', '存量计划')`,
        [planEventId, userId, planId]);
        await instance.query(db, `INSERT INTO reminder_deferrals (user_id, reminder_group, business_day)
          VALUES (?, 'month_budget', '2026-12-09')`, [userId]);
        assert.deepEqual(await deferralColumns(instance, db), []);
        const snapshot = async () => {
          const rows = [];
          for (const table of eventTables) {
            rows.push(...await instance.query(db, `SELECT * FROM ${table} ORDER BY id`));
          }
          return rows;
        };
        const original = await snapshot();
        assert.equal(original.length, eventTables.length);
        const checkUpgrade = async () => {
          assert.deepEqual(await deferralColumns(instance, db), [...eventTables].sort());
          assert.deepEqual(await snapshot(), original.map((row) => ({ ...row, deferred_day: null })));
          assert.equal((await instance.query(db, 'SELECT business_day FROM reminder_deferrals WHERE user_id=?', [userId]))[0].business_day, '2026-12-09');
        };

        await mkdir(dirname(candidate));
        try {
          if (boundary === 0) {
            await writeFile(candidate, sql);
            const upgraded = await run();
            assert.equal(upgraded.code, 0, upgraded.output);
          } else {
            const partial = [...steps.slice(0, boundary), 'INVALID_DEFERRAL_DDL', ...steps.slice(boundary)];
            await writeFile(candidate, partial.join(';\n') + ';\n');
            assert.notEqual((await run()).code, 0);
            assert.deepEqual(await deferralColumns(instance, db), eventTables.slice(0, completed).sort());
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            for (const statement of steps) await instance.query(db, statement);
            await checkUpgrade();
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', deferralMigration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0, resolved.output);
          }

          await checkUpgrade();
          // 有新版写入之后再重跑，防止重复执行清空已保存的推迟日或确认记录。
          for (const table of eventTables) {
            await instance.query(db, `UPDATE ${table} SET deferred_day='2026-12-10', confirmed_at=NOW(3) WHERE user_id=?`, [userId]);
          }
          const populated = await snapshot();
          for (const statement of steps) await instance.query(db, statement);
          const before = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), before);

          assert.deepEqual(await snapshot(), populated);

          // 旧服务（不知晓 deferred_day 列）仍能向三张事件表写入数据。
          await instance.query(db, `INSERT INTO reminder_events
            (id, user_id, reminder_group, source_key_hash, title, detail, created_at)
            VALUES (?, ?, 'month_budget', ?, '旧写', '兼容', NOW(3))`,
          [ledgerId(), userId, 'b'.repeat(64)]);
          await instance.query(db, `INSERT INTO subscription_reminder_events
            (id, user_id, subscription_id, period_on, title, detail)
            VALUES (?, ?, ?, '2027-01-10', '旧写订阅', '兼容')`,
          [ledgerId(), userId, subId]);
          await instance.query(db, `INSERT INTO planned_expense_reminder_events
            (id, user_id, planned_expense_id, period_on, title, detail)
            VALUES (?, ?, ?, '2027-01-10', '旧写计划', '兼容')`,
          [ledgerId(), userId, planId]);

          const mixed = await snapshot();
          assert.equal(mixed.length, 2 * eventTables.length);
          assert.deepEqual(mixed.filter((row) => row.deferred_day !== null), populated);
          assert.equal(mixed.filter((row) => row.deferred_day === null && row.confirmed_at === null).length, eventTables.length);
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
    assert.ok(basename(scratch).startsWith('.work-reminder-deferrals-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function reminderChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { RemindersService, REMINDER_CLOCK } = await code('reminders/reminders.service.js');
  const { SUBSCRIPTION_CLOCK } = await code('subscriptions/subscriptions.service.js');
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const runtime = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), IMPORT_CONFIRM_ENABLED: 'true',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
  };
  const previous = Object.fromEntries(Object.keys(runtime).map((key) => [key, process.env[key]]));
  Object.assign(process.env, runtime);
  const clock = { now: new Date('2026-11-23T15:59:59.999Z') };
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
    const password = 'test-only reminder fixture';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['reminder_owner', 'reminder_peer', 'reminder_daily', 'reminder_import', 'reminder_item_owner', 'reminder_item_peer']
      .map((account) => ({ id: ledgerId(), account, passwordHash }));
    await app.get(PrismaService).user.createMany({ data: users });
    const tokens = [];
    for (const { account } of users) {
      const login = await api.post('/auth/login').set('Idempotency-Key', ledgerKey()).send({ account, password }).expect(200);
      tokens.push(login.body.data.token);
    }
    const produce = (group, sourceKey, owner = 0, budgetPercent) => app.get(RemindersService).enqueue({
      userId: users[owner].id, group, sourceKey, title: sourceKey, detail: '本地测试条目', budgetPercent,
    });
    const get = (path, owner = 0) => api.get(`/reminders/${path}`).set('Authorization', `Bearer ${tokens[owner]}`);
    const put = (path, body, owner = 0) => api.put(`/reminders/${path}`)
      .set('Authorization', `Bearer ${tokens[owner]}`).send(body);
    const pending = async (owner = 0) => (await get('pending', owner).expect(200)).body.data.groups;
    const groupOf = (groups, group) => groups.find((entry) => entry.group === group)?.items ?? [];
    let week, month, subscription, renewed, foreign;
    let preferences;

    await check('提醒设置默认值、重复保存与并发版本冲突、账号隔离', async () => {
      await api.get('/reminders/pending').expect(401);
      const defaults = (await get('preferences').expect('Cache-Control', 'no-store').expect(200)).body.data;
      assert.deepEqual(defaults, { dailyLedgerEnabled: false, budgetEnabled: true, subscriptionEnabled: true,
        plannedExpenseEnabled: true, plannedExpenseLeadDays: 3, customBudgetPercent: null,
        subscriptionLeadDays: 3, version: 0 });
      const updated = { ...defaults, dailyLedgerEnabled: true, customBudgetPercent: 120 };
      preferences = (await put('preferences', updated).expect(200)).body.data;
      assert.deepEqual(preferences, { ...updated, version: 1 });
      assert.deepEqual((await put('preferences', updated).expect(200)).body.data, preferences);
      const stale = await put('preferences', { ...updated, customBudgetPercent: 150 }).expect(409);
      assert.equal(stale.body.error.code, 'REMINDER_PREFERENCE_CONFLICT');
      assert.deepEqual((await get('preferences', 1).expect(200)).body.data, defaults);
    });

    await check('并发生成防重，同类合并，周月和账号各自隔离', async () => {
      week = await produce('week_budget', '本周达到80%', 0, 80);
      month = await produce('month_budget', '本月达到100%', 0, 100);
      [subscription, renewed] = await Promise.all([produce('subscription', '音乐会员'), produce('subscription', '音乐会员')]);
      assert.deepEqual(subscription, renewed);
      renewed = await produce('subscription', '云盘会员');
      foreign = await produce('subscription', '音乐会员', 1);
      assert.notEqual(subscription.id, foreign.id);
      const result = await pending();
      assert.deepEqual(result.map(({ group }) => group), ['week_budget', 'month_budget', 'subscription']);
      assert.equal(groupOf(result, 'week_budget')[0].id, week.id);
      assert.equal(groupOf(result, 'month_budget')[0].id, month.id);
      assert.deepEqual(new Set(groupOf(result, 'subscription').map(({ id }) => id)), new Set([subscription.id, renewed.id]));
      assert.equal(groupOf(await pending(1), 'subscription')[0].id, foreign.id);
    });

    await check('批量确认只处理当前快照，拒绝混入他人条目，重试与重复生成安全', async () => {
      const confirmation = 'groups/subscription/confirmation';
      await put(confirmation, { ids: [subscription.id, foreign.id] }).expect(404);
      assert.equal(groupOf(await pending(), 'subscription').length, 2);
      const arriving = await produce('subscription', '新到的续费');
      const snapshot = { ids: [subscription.id, renewed.id] };
      await Promise.all([put(confirmation, snapshot).expect(200), put(confirmation, snapshot).expect(200)]);
      assert.deepEqual(await produce('subscription', '音乐会员'), subscription);
      assert.deepEqual(groupOf(await pending(), 'subscription').map(({ id }) => id), [arriving.id]);
    });

    await check('关闭周预算当天隐藏该组，月预算照常，北京时间跨日恢复，旧重试不延长', async () => {
      const deferral = 'groups/week_budget/deferral';
      const day = { businessDay: '2026-11-23' };
      await put(deferral, day).expect(200);
      const laterWeek = await produce('week_budget', '本周达到100%', 0, 100);
      assert.equal(groupOf(await pending(), 'week_budget').length, 0);
      assert.equal(groupOf(await pending(), 'month_budget')[0].id, month.id);
      clock.now = new Date('2026-11-23T16:00:00.000Z');
      await put(deferral, day).expect(200);
      assert.deepEqual(new Set(groupOf(await pending(), 'week_budget').map(({ id }) => id)),
        new Set([week.id, laterWeek.id]));
      await put(deferral, { businessDay: '2026-11-25' }).expect(400);
    });

    await check('当天调整提醒偏好后，待确认队列立即按新配置过滤', async () => {
      await produce('week_budget', '120% custom', 0, 120);
      await produce('planned_expense', '测试教材');
      assert.equal(groupOf(await pending(), 'week_budget').length, 3);
      preferences = (await put('preferences', { ...preferences, customBudgetPercent: 130, plannedExpenseEnabled: false })
        .expect(200)).body.data;
      const result = await pending();
      assert.equal(groupOf(result, 'week_budget').length, 2);
      assert.equal(groupOf(result, 'planned_expense').length, 0);
      await put('preferences', { ...preferences, plannedExpenseEnabled: true }).expect(200);
      assert.equal(groupOf(await pending(), 'planned_expense').length, 1);
    });
    await reminderTriggerChecks({ api, clock, check, instance, db, tokens: tokens.slice(2, 4) });

    await check('预算条目级推迟：取消 80% 不屏蔽同日 100%，跨日恢复，跨组与跨账号隔离', async () => {
      clock.now = new Date('2026-12-10T04:00:00.000Z');
      const owner = 4;
      const peer = 5;
      const day = '2026-12-10';
      const auth = { Authorization: `Bearer ${tokens[owner]}` };
      const spend = async (amount) => {
        await api.post('/ledger/entries').set(auth).set('Idempotency-Key', ledgerKey())
          .send({ amount, occurredOn: day, direction: 'expense' }).expect(201);
        await api.post('/reminders/budget-alerts/evaluate').set(auth).expect(200);
      };
      for (const [period, start] of [['week', '2026-12-07'], ['month', '2026-12-01']]) {
        await api.put('/budgets').set(auth).set('Idempotency-Key', ledgerKey())
          .send({ period, start, amount: '100', expectedVersion: 0 }).expect(200);
      }
      await spend('80');
      const reached = await pending(owner);
      assert.deepEqual(reached.flatMap(({ items }) => items.map(({ title }) => title)), ['周预算达到 80%', '月预算达到 80%']);
      const [w80] = groupOf(reached, 'week_budget');
      const [m80] = groupOf(reached, 'month_budget');
      const peerW80 = await produce('week_budget', 'item-peer-week-80', peer, 80);
      await put('groups/week_budget/deferral', { businessDay: day, ids: [] }, owner).expect(400);
      // 错组与跨账号推迟不得产生影响。
      await put('groups/month_budget/deferral', { businessDay: day, ids: [w80.id] }, owner).expect(200);
      await put('groups/week_budget/deferral', { businessDay: day, ids: [w80.id] }, peer).expect(200);
      assert.deepEqual(groupOf(await pending(owner), 'week_budget').map(({ id }) => id), [w80.id]);

      const deferWeek = () => put('groups/week_budget/deferral', { businessDay: day, ids: [w80.id] }, owner).expect(200);
      const responses = await Promise.all([deferWeek(), deferWeek()]);
      for (const response of responses) assert.deepEqual(response.body.data, { businessDay: day });
      await put('groups/month_budget/deferral', { businessDay: day, ids: [m80.id] }, owner).expect(200);
      assert.deepEqual(await pending(owner), []);
      await spend('20');
      const full = await pending(owner);
      assert.deepEqual(full.flatMap(({ items }) => items.map(({ title }) => title)), ['周预算达到 100%', '月预算达到 100%']);
      const [w100] = groupOf(full, 'week_budget');
      const [m100] = groupOf(full, 'month_budget');
      await put('groups/month_budget/confirmation', { ids: [m100.id] }, owner).expect(200);
      await api.post('/reminders/budget-alerts/evaluate').set(auth).expect(200);
      assert.deepEqual(groupOf(await pending(owner), 'month_budget'), []);
      assert.deepEqual(groupOf(await pending(peer), 'week_budget').map(({ id }) => id), [peerW80.id]);

      // 跨北京午夜：未确认的 80% 恢复；旧日期重放不得压制新的一天。
      clock.now = new Date('2026-12-10T16:00:00.000Z');
      assert.deepEqual(groupOf(await pending(owner), 'month_budget').map(({ id }) => id), [m80.id]);
      assert.deepEqual(new Set(groupOf(await pending(owner), 'week_budget').map(({ id }) => id)),
        new Set([w80.id, w100.id]));
      await put('groups/week_budget/deferral', { businessDay: day, ids: [w100.id] }, owner).expect(200);
      assert.deepEqual(new Set(groupOf(await pending(owner), 'week_budget').map(({ id }) => id)),
        new Set([w80.id, w100.id]));
    });

    await check('订阅条目级推迟：取消订阅 A 后新建订阅 B 照常提醒，次日 A 恢复', async () => {
      clock.now = new Date('2026-12-10T04:00:00.000Z');
      const owner = 4;
      const auth = { Authorization: `Bearer ${tokens[owner]}` };
      await api.post('/subscriptions').set(auth).send({
        id: ledgerId(), name: '视频会员A', amount: '15.00', cycle: 'monthly', nextRenewalOn: '2026-12-12',
      }).expect(201);
      await api.post('/reminders/subscription-reminders/evaluate').set(auth).expect(200);
      const firstList = groupOf(await pending(owner), 'subscription');
      assert.equal(firstList.length, 1);
      const subAEventId = firstList[0].id;

      const legacy = await produce('subscription', '旧版续费事件', owner);
      const batch = { businessDay: '2026-12-10', ids: [subAEventId, legacy.id, ledgerId()] };
      await put('groups/subscription/deferral', batch, 5).expect(200);
      assert.equal(groupOf(await pending(owner), 'subscription').length, 2);
      // 同组新旧事件在同一事务内写入。第二张表写入失败时，已写入的推迟也必须回滚。
      await instance.query(db, `CREATE TRIGGER issue181_fail_legacy BEFORE UPDATE ON reminder_events FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'`);
      try {
        await put('groups/subscription/deferral', batch, owner).expect(503);
        assert.equal(groupOf(await pending(owner), 'subscription').length, 2);
      } finally {
        await instance.query(db, 'DROP TRIGGER issue181_fail_legacy');
      }
      await put('groups/subscription/deferral', batch, owner).expect(200);
      assert.equal(groupOf(await pending(owner), 'subscription').length, 0);

      await api.post('/subscriptions').set(auth).send({
        id: ledgerId(), name: '音乐会员B', amount: '18.00', cycle: 'monthly', nextRenewalOn: '2026-12-12',
      }).expect(201);
      await api.post('/reminders/subscription-reminders/evaluate').set(auth).expect(200);
      const secondList = groupOf(await pending(owner), 'subscription');
      assert.equal(secondList.length, 1);
      assert.match(secondList[0].title, /音乐会员B/);

      // 确认 B 顺延且不影响已推迟的 A；跨日后 A 恢复。
      await put('groups/subscription/confirmation', { ids: [secondList[0].id] }, owner).expect(200);
      await put('groups/subscription/deferral', { businessDay: '2026-12-10', ids: [secondList[0].id] }, owner).expect(200);
      const subscriptions = (await api.get('/subscriptions').set(auth).expect(200)).body.data.items;
      assert.equal(subscriptions.find(({ name }) => name === '音乐会员B').nextRenewalOn, '2027-01-12');
      assert.equal(subscriptions.find(({ name }) => name === '视频会员A').nextRenewalOn, '2026-12-12');
      const [confirmed] = await instance.query(db, 'SELECT deferred_day FROM subscription_reminder_events WHERE id=?', [secondList[0].id]);
      assert.equal(confirmed.deferred_day, null);
      assert.equal(groupOf(await pending(owner), 'subscription').length, 0);

      clock.now = new Date('2026-12-10T16:00:00.000Z');
      const nextDay = groupOf(await pending(owner), 'subscription');
      assert.deepEqual(new Set(nextDay.map(({ id }) => id)), new Set([subAEventId, legacy.id]));
    });

    await check('计划支出条目级推迟：取消计划 A 后新建计划 B 照常提醒，已撤回 ID 推迟幂等，次日 A 恢复', async () => {
      clock.now = new Date('2026-12-10T04:00:00.000Z');
      const owner = 4;
      const auth = { Authorization: `Bearer ${tokens[owner]}` };
      await api.post('/planned-expenses').set(auth).send({
        id: ledgerId(), name: '计划A', amount: '100.00', plannedOn: '2026-12-12',
      }).expect(201);
      await api.post('/reminders/planned-expenses/evaluate').set(auth).expect(200);
      const firstList = groupOf(await pending(owner), 'planned_expense');
      assert.equal(firstList.length, 1);
      const planAEventId = firstList[0].id;

      await put('groups/planned_expense/deferral', { businessDay: '2026-12-10', ids: [planAEventId] }, 5).expect(200);
      assert.equal(groupOf(await pending(owner), 'planned_expense').length, 1);
      await put('groups/planned_expense/deferral', { businessDay: '2026-12-10', ids: [planAEventId] }, owner).expect(200);
      assert.equal(groupOf(await pending(owner), 'planned_expense').length, 0);

      const planBId = ledgerId();
      await api.post('/planned-expenses').set(auth).send({
        id: planBId, name: '计划B', amount: '200.00', plannedOn: '2026-12-12',
      }).expect(201);
      await api.post('/reminders/planned-expenses/evaluate').set(auth).expect(200);
      const secondList = groupOf(await pending(owner), 'planned_expense');
      assert.equal(secondList.length, 1);
      assert.match(secondList[0].title, /计划B/);
      const planBEventId = secondList[0].id;

      // 取消计划 B 撤回其事件后，使用旧事件 ID 重试推迟仍幂等返回 200。
      await api.delete(`/planned-expenses/${planBId}`).set(auth).set('x-planned-expense-version', '1').expect(200);
      await put('groups/planned_expense/deferral', { businessDay: '2026-12-10', ids: [planBEventId] }, owner).expect(200);

      // 跨北京午夜后未确认的计划 A 恢复展示；确认 A 后不再出现。
      clock.now = new Date('2026-12-10T16:00:00.000Z');
      assert.deepEqual(groupOf(await pending(owner), 'planned_expense').map(({ id }) => id), [planAEventId]);
      await put('groups/planned_expense/confirmation', { ids: [planAEventId] }, owner).expect(200);
      await api.post('/reminders/planned-expenses/evaluate').set(auth).expect(200);
      assert.equal(groupOf(await pending(owner), 'planned_expense').length, 0);
    });
  } finally {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
