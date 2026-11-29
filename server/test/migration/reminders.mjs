import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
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

export async function reminderChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { RemindersService, REMINDER_CLOCK } = await code('reminders/reminders.service.js');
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
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true, installmentsEnabled: true })
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
    const api = request(app.getHttpServer());
    const password = 'test-only reminder fixture';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['reminder_owner', 'reminder_peer', 'reminder_daily', 'reminder_import']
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
    await reminderTriggerChecks({ api, clock, check, instance, db, tokens: tokens.slice(2) });
  } finally {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
