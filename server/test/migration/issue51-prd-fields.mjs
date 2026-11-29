import 'reflect-metadata';
import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { migrate } from '../../scripts/db/command.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');
const LEGACY_ENTRY = 'INSERT INTO ledger_entries ' +
  '(id, user_id, amount_minor, direction, category_id, occurred_on, merchant, note, version, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

async function seedLegacy(instance, database, userId, categoryId, entryId) {
  await instance.query(database,
    'INSERT INTO users (id, account, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [userId, `issue51_${userId.slice(0, 8)}`, 'legacy-password-hash', '2026-11-01 00:00:00.000']);
  await instance.query(database,
    'INSERT INTO categories (id, user_id, name, icon, direction, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [categoryId, userId, '餐饮', 'food', 'expense', '2026-11-01 00:00:00.000', '2026-11-01 00:00:00.000']);
  await instance.query(database, LEGACY_ENTRY,
    [entryId, userId, 1800, 'expense', categoryId, '2026-11-03', '三食堂', '历史账目', 1,
      '2026-11-03 00:00:00.000', '2026-11-03 00:00:00.000']);
}

/** 真实 MySQL 带数据升级、部分 DDL 失败恢复和旧服务显式列写入兼容。 */
export async function issue51MigrationChecks({ root, base, instance, check }) {
  const source = resolve(root, 'prisma/migrations');
  const names = (await readdir(source, { withFileTypes: true }))
    .filter(row => row.isDirectory()).map(row => row.name).sort();
  const name = names.find(value => value.endsWith('_issue51_prd_fields'));
  assert.ok(name, '缺少 #51 迁移');
  const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map(part => part.trim()).filter(Boolean);
  assert.equal(statements.length, 2, '本批迁移应为两条 DDL');

  for (const scenario of ['upgrade', 'after-first-ddl', 'after-second-ddl']) {
    const boundary = scenario === 'upgrade' ? 0 : scenario === 'after-first-ddl' ? 1 : 2;
    await check(scenario === 'upgrade' ? '#51 迁移带数据升级保留旧账目与旧分类' :
      `#51 迁移第 ${boundary} 条 DDL 后中断：停止、识别状态与重建重放`, async () => {
      const scratch = await mkdtemp(join(base, '.work-issue51-'));
      try {
        await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
        await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
        await mkdir(join(scratch, 'migrations'));
        for (const previous of names.filter(value => value < name)) {
          await cp(join(source, previous), join(scratch, 'migrations', previous), { recursive: true });
        }
        await cp(join(source, 'migration_lock.toml'), join(scratch, 'migrations/migration_lock.toml'));
        const database = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
        assert.equal((await run()).code, 0);
        const userId = id(), categoryId = id(), entryId = id();
        await seedLegacy(instance, database, userId, categoryId, entryId);
        const snapshot = () => instance.query(database,
          'SELECT id, amount_minor, direction, occurred_on, merchant, note FROM ledger_entries ORDER BY id');
        const before = await snapshot();
        await mkdir(join(scratch, 'migrations', name));
        const file = join(scratch, 'migrations', name, 'migration.sql');
        const parts = boundary === 0 ? null
          : [...statements.slice(0, boundary), 'INVALID_ISSUE51_MIGRATION', ...statements.slice(boundary)];
        await writeFile(file, parts === null ? sql : parts.join(';\n') + ';\n', 'utf8');
        const upgraded = await run();
        if (boundary !== 0) {
          assert.notEqual(upgraded.code, 0);
          const added = await instance.query(database,
            "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND ((TABLE_NAME='ledger_entries' AND COLUMN_NAME IN ('scene','source')) OR (TABLE_NAME='categories' AND COLUMN_NAME='is_preset'))",
            [database]);
          assert.equal(added.length, boundary === 1 ? 2 : 3, '失败边界应留下对应数量的新增列');
          assert.deepEqual(await snapshot(), before, '失败迁移不得改写旧账目');
          const failed = (await instance.query(database,
            'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]))[0];
          assert.equal(failed.finished_at, null);
          assert.equal(failed.rolled_back_at, null);
          await assertFailedHistoryBlocksDeploy(instance, database, run);
          await instance.rebuild(database);
          await rm(join(scratch, 'migrations', name), { recursive: true });
          // 重建库不释放命名锁：上一次失败部署的会话退出后再部署旧历史。
          await waitForMigrationLocks(instance, database);
          assert.equal((await run()).code, 0);
          await seedLegacy(instance, database, userId, categoryId, entryId);
          await mkdir(join(scratch, 'migrations', name));
          await writeFile(file, sql, 'utf8');
          assert.equal((await run()).code, 0);
        } else assert.equal(upgraded.code, 0, upgraded.output);

        const old = (await instance.query(database, 'SELECT scene, source FROM ledger_entries WHERE id=?', [entryId]))[0];
        assert.equal(old.scene, null);
        assert.equal(old.source, 'manual');
        const oldCategory = (await instance.query(database, 'SELECT is_preset FROM categories WHERE id=?', [categoryId]))[0];
        assert.equal(Number(oldCategory.is_preset), 0);
        assert.deepEqual(await snapshot(), before, '升级不得改写既有账务数据');

        // 旧版本服务不感知新列：显式列名写入由数据库默认值补齐。
        const legacyId = id();
        await instance.query(database, LEGACY_ENTRY,
          [legacyId, userId, 770, 'expense', null, '2026-11-04', '打印店', '旧服务写入', 1,
            '2026-11-04 00:00:00.000', '2026-11-04 00:00:00.000']);
        const legacy = (await instance.query(database,
          'SELECT scene, source FROM ledger_entries WHERE id=?', [legacyId]))[0];
        assert.equal(legacy.scene, null);
        assert.equal(legacy.source, 'manual');
        assert.equal((await run()).code, 0, '重复 deploy 保持历史');
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });
  }
}

/** 真实 HTTP：注册预置分类、场景/来源字段与精确总笔数。 */
export async function issue51PrdChecks({ root, instance, check }) {
  const code = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const names = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY', 'DB_SOCKET_TIMEOUT_MS',
    'AUTH_RESET_LINK_READY', 'AUTH_RESET_LINK_URL'];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '3011';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_SOCKET_TIMEOUT_MS = '1500';
  process.env.AUTH_RESET_LINK_READY = 'true';
  process.env.AUTH_RESET_LINK_URL = 'https://reset.example.test/account/reset';
  const status = await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'");
  process.env.DB_AUTH_RSA_PUBLIC_KEY = status[0].Value;
  const secrets = new Map([['v1', randomBytes(32)]]);
  let app;
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', directRegistration: true, activeKeyId: 'v1', keys: secrets })
      .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
    const server = app.getHttpServer();
    const get = (path, token) => request(server).get(path).set('Authorization', `Bearer ${token}`);
    const post = (path, token, body) => request(server).post(path)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key()).send(body);
    const patch = (path, token, body) => request(server).patch(path)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key()).send(body);
    const del = (path, token) => request(server).delete(path)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key());
    const account = `issue51_${id().slice(0, 8)}`, password = 'Issue51!Pass2026';
    let token, categories, expenseCategory;
    const entries = [];

    await check('#51 注册新账号恰好生成 10 个预置分类并标记 isPreset', async () => {
      const registered = await request(server).post('/auth/dev-registration')
        .set('Idempotency-Key', key()).send({ account, password });
      assert.equal(registered.status, 201, JSON.stringify(registered.body));
      const login = await request(server).post('/auth/login')
        .set('Idempotency-Key', key()).send({ account, password });
      assert.equal(login.status, 200);
      token = login.body.data.token;
      const response = await get('/categories', token);
      assert.equal(response.status, 200);
      categories = response.body.data;
      assert.equal(categories.length, 10);
      assert.ok(categories.every(category => category.isPreset === true));
      assert.ok(categories.some(category => category.direction === 'income' && category.name === '退款'));
      expenseCategory = categories.find(category => category.direction === 'expense' && category.name === '餐饮');
      assert.ok(expenseCategory);
    });

    await check('#51 注册事务中预置分类写入失败时整体回滚，恢复后可重新注册', async () => {
      const failedAccount = `issue51_fail_${id().slice(0, 8)}`;
      const count = async () => {
        const rows = await instance.query(database, `SELECT
          (SELECT COUNT(*) FROM users) AS users,
          (SELECT COUNT(*) FROM categories) AS categories,
          (SELECT COUNT(*) FROM auth_requests) AS requests`);
        return { users: Number(rows[0].users), categories: Number(rows[0].categories),
          requests: Number(rows[0].requests) };
      };
      const before = await count();
      await instance.query(database, `CREATE TRIGGER fail_preset_insert BEFORE INSERT ON categories
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure'`);
      try {
        const failed = await request(server).post('/auth/dev-registration')
          .set('Idempotency-Key', key()).send({ account: failedAccount, password });
        assert.equal(failed.status, 503);
        assert.equal(failed.body.error.code, 'SERVICE_UNAVAILABLE');
        const afterFailure = await count();
        assert.equal(afterFailure.users, before.users, '失败注册不得留下用户');
        assert.equal(afterFailure.categories, before.categories, '失败注册不得留下预置分类');
        // 第一事务的认领记录按「结果未知、原键重试」保留，但不得产生成功用户或分类。
        assert.ok(afterFailure.requests >= before.requests);
      } finally {
        await instance.query(database, 'DROP TRIGGER IF EXISTS fail_preset_insert');
      }
      const retried = await request(server).post('/auth/dev-registration')
        .set('Idempotency-Key', key()).send({ account: failedAccount, password });
      assert.equal(retried.status, 201, JSON.stringify(retried.body));
      const created = await instance.query(database,
        'SELECT COUNT(*) AS n FROM categories WHERE user_id IN (SELECT id FROM users WHERE account=?)', [failedAccount]);
      assert.equal(Number(created[0].n), 10);
    });

    await check('#51 预置分类不可删除或改名，同名创建冲突且分类表不变', async () => {
      const removed = await del(`/categories/${expenseCategory.id}`, token);
      assert.equal(removed.status, 409);
      assert.equal(removed.body.error.code, 'CATEGORY_PRESET');
      const renamed = await patch(`/categories/${expenseCategory.id}`, token, { name: '改名' });
      assert.equal(renamed.status, 409);
      assert.equal(renamed.body.error.code, 'CATEGORY_PRESET');
      const duplicate = await post('/categories', token,
        { name: '餐饮', icon: 'food', direction: 'expense' });
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error.code, 'CATEGORY_NAME_CONFLICT');
      assert.equal((await get('/categories', token)).body.data.length, 10);
    });

    await check('#51 列表返回精确总笔数、场景与来源，翻页不改变总数', async () => {
      const create = async body => {
        const response = await post('/ledger/entries', token, body);
        assert.equal(response.status, 201, JSON.stringify(response.body));
        return response.body.data;
      };
      entries.push(await create({ amount: '18.00', direction: 'expense', occurredOn: '2026-11-03',
        merchant: '三食堂', scene: 'takeout' }));
      entries.push(await create({ amount: '7.70', direction: 'expense', occurredOn: '2026-11-03',
        merchant: '打印店', categoryId: expenseCategory.id }));
      entries.push(await create({ amount: '20.00', direction: 'income', occurredOn: '2026-11-04', merchant: '退款' }));
      const page = await get('/ledger/entries?from=2026-11-01&to=2026-12-01&limit=20', token);
      assert.equal(page.status, 200);
      assert.equal(page.body.data.totalCount, 3);
      assert.equal(page.body.data.items.length, 3);
      assert.deepEqual(page.body.data.totals, { income: '20.00', expense: '25.70', balance: '-5.70' });
      const first = page.body.data.items.find(item => item.id === entries[0].id);
      assert.equal(first.scene, 'takeout');
      assert.equal(first.source, 'manual');
      const paged = await get('/ledger/entries?from=2026-11-01&to=2026-12-01&limit=2', token);
      assert.equal(paged.body.data.totalCount, 3);
      assert.ok(paged.body.data.nextCursor);
      const second = await get(
        `/ledger/entries?from=2026-11-01&to=2026-12-01&limit=2&cursor=${paged.body.data.nextCursor}`, token);
      assert.equal(second.body.data.totalCount, 3);
      assert.deepEqual(second.body.data.totals, page.body.data.totals);
    });

    await check('#51 场景可写入与清空，收入场景与伪造来源被拒绝，编辑不改来源', async () => {
      const detail = await get(`/ledger/entries/${entries[0].id}`, token);
      assert.equal(detail.body.data.scene, 'takeout');
      const changed = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: detail.body.data.version, scene: 'dine_in' });
      assert.equal(changed.status, 200);
      assert.equal(changed.body.data.scene, 'dine_in');
      assert.equal(changed.body.data.source, 'manual');
      const cleared = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: changed.body.data.version, scene: null });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.data.scene, null);
      const incomeScene = await post('/ledger/entries', token,
        { amount: '1.00', direction: 'income', occurredOn: '2026-11-05', scene: 'takeout' });
      assert.equal(incomeScene.status, 400);
      assert.equal(incomeScene.body.error.code, 'INVALID_SCENE');
      const forged = await post('/ledger/entries', token,
        { amount: '1.00', direction: 'expense', occurredOn: '2026-11-05', source: 'wechat' });
      assert.equal(forged.status, 400);
      assert.equal(forged.body.error.code, 'INVALID_REQUEST');
      const incomeEdit = await patch(`/ledger/entries/${entries[2].id}`, token,
        { version: entries[2].version, scene: 'takeout' });
      assert.equal(incomeEdit.status, 400);
      assert.equal(incomeEdit.body.error.code, 'INVALID_SCENE');
    });

    await check('#51 编辑伪造来源被拒绝，方向改为收入时清空场景且收入不可再写场景', async () => {
      const before = (await get(`/ledger/entries/${entries[0].id}`, token)).body.data;
      const forged = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: before.version, source: 'wechat' });
      assert.equal(forged.status, 400);
      assert.equal(forged.body.error.code, 'INVALID_REQUEST');
      const withScene = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: before.version, scene: 'takeout' });
      assert.equal(withScene.status, 200);
      assert.equal(withScene.body.data.scene, 'takeout');
      const toIncome = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: withScene.body.data.version, direction: 'income' });
      assert.equal(toIncome.status, 200);
      assert.equal(toIncome.body.data.direction, 'income');
      assert.equal(toIncome.body.data.scene, null);
      assert.equal(toIncome.body.data.source, 'manual');
      const afterIncome = await patch(`/ledger/entries/${entries[0].id}`, token,
        { version: toIncome.body.data.version, scene: 'dine_in' });
      assert.equal(afterIncome.status, 400);
      assert.equal(afterIncome.body.error.code, 'INVALID_SCENE');
      const incomeBefore = (await get(`/ledger/entries/${entries[2].id}`, token)).body.data;
      const flipped = await patch(`/ledger/entries/${entries[2].id}`, token,
        { version: incomeBefore.version, direction: 'expense', scene: 'dine_in' });
      assert.equal(flipped.status, 200);
      assert.equal(flipped.body.data.direction, 'expense');
      assert.equal(flipped.body.data.scene, 'dine_in');
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
