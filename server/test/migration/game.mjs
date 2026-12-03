import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { ledgerId, ledgerKey, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261125120000_game_campus';

export async function gameMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-game-ddl-'));
  const source = join(root, 'prisma/migrations');
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const gameTables = (db) => instance.query(db, "SHOW TABLES LIKE 'game\\_%'");
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < migration) await cp(join(source, name), join(target, name), { recursive: true });
    }
    for (const boundary of [0, ...statements.map((_, index) => index + 1)]) {
      await check(boundary === 0 ? '校园表随既有账号与账目升级，重复部署不变' :
        `校园迁移在第 ${boundary} 条 DDL 后失败并从实际结构恢复`, async () => {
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
        assert.equal((await gameTables(db)).length, 0);

        await mkdir(dirname(candidate));
        try {
          if (boundary === 0) {
            await writeFile(candidate, sql);
            const upgraded = await run();
            assert.equal(upgraded.code, 0, upgraded.output);
          } else {
            const partial = [...statements.slice(0, boundary), 'INVALID_GAME_DDL', ...statements.slice(boundary)];
            await writeFile(candidate, partial.join(';\n') + ';\n');
            assert.notEqual((await run()).code, 0);
            assert.equal((await gameTables(db)).length, boundary);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            for (const statement of statements.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0, resolved.output);
          }
          assert.equal((await gameTables(db)).length, 5);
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
    assert.ok(basename(scratch).startsWith('.work-game-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
  await gameMutationMigrationChecks({ root, base, instance, check });
  await gameExchangeMigrationChecks({ root, base, instance, check });
  await gameCitizenMigrationChecks({ root, base, instance, check });
  await gameExchangeCapacityMigrationChecks({ root, base, instance, check });
  await gameSeasonMigrationCheck({ root, base, instance, check });
}

async function gameSeasonMigrationCheck({ root, base, instance, check }) {
  const name = '20261203150000_game_seasons';
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-game-seasons-'));
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const version of await readdir(source)) {
      if (version === 'migration_lock.toml' || version < name) {
        await cp(join(source, version), join(target, version), { recursive: true });
      }
    }
    await check('校史馆迁移保留旧校园与跨月楼，旧服务写入和重复 DDL 均可继续', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      const before = await run();
      assert.equal(before.code, 0, before.output);
      const { userId } = await seedLedgerHistory(instance, db);
      await instance.query(db, `INSERT INTO game_campuses
        (user_id,rules_version,season,coins,vault_milli,settled_at,created_at)
        VALUES (?,'campus-v2','2026-11',235,34000,'2026-12-01 00:00:00','2026-11-20 00:00:00')`, [userId]);
      const legacyBuild = (x, createdAt) => instance.query(db, `INSERT INTO game_buildings
        (id,user_id,family,level,tile_x,tile_y,created_at) VALUES (?,?,'canteen',1,?,0,?)`, [ledgerId(), userId, x, createdAt]);
      await legacyBuild(0, '2026-11-29 00:00:00');
      const campusRows = await instance.query(db, 'SELECT * FROM game_campuses');
      const oldBuildings = await instance.query(db, 'SELECT * FROM game_buildings ORDER BY tile_x');
      await cp(join(source, name), join(target, name), { recursive: true });
      const upgraded = await run();
      assert.equal(upgraded.code, 0, upgraded.output);
      const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
      await instance.query(db, sql.trim().replace(/;$/, ''));
      await legacyBuild(1, '2026-12-01 02:00:00');
      assert.equal((await run()).code, 0);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM game_campuses'), campusRows);
      const buildings = await instance.query(db, 'SELECT * FROM game_buildings ORDER BY tile_x');
      assert.equal(buildings.length, 2);
      assert.deepEqual(buildings.slice(0, 1), oldBuildings);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM game_seasons'), []);
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-seasons-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function gameExchangeCapacityMigrationChecks({ root, base, instance, check }) {
  const name = '20261202233000_game_exchange_point_capacity';
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-game-exchange-capacity-'));
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, name, 'migration.sql');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const version of await readdir(source)) {
      if (version === 'migration_lock.toml' || version < name) {
        await cp(join(source, version), join(target, version), { recursive: true });
      }
    }
    const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
    await check('扩宽兑换积分列保留旧记录，DDL 完成后迁移中断可向前恢复', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      const deployed = await run();
      assert.equal(deployed.code, 0, deployed.output);
      const { userId, now } = await seedLedgerHistory(instance, db);
      const insert = (points) => instance.query(db, `INSERT INTO game_exchanges
        (id,user_id,week_start,coins,points,created_at) VALUES (?,?,'2026-11-23',?,?,?)`,
      [ledgerId(), userId, points * 100, points, now]);
      const rows = () => instance.query(db, 'SELECT * FROM game_exchanges WHERE user_id=? ORDER BY points', [userId]);
      const pointType = async () => (await instance.query(db, "SHOW COLUMNS FROM game_exchanges LIKE 'points'"))[0].Type;
      assert.equal(await pointType(), 'tinyint');
      await insert(20);
      const before = await rows();
      await mkdir(dirname(candidate));
      await writeFile(candidate, sql + '\nINVALID_GAME_EXCHANGE_CAPACITY_DDL;\n');
      assert.notEqual((await run()).code, 0);
      assert.equal(await pointType(), 'int');
      assert.deepEqual(await rows(), before);
      await assertFailedHistoryBlocksDeploy(instance, db, run);

      await writeFile(candidate, sql);
      const recovery = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
        'migrate', 'resolve', '--applied', name, '--config', config],
      { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
      assert.equal(recovery.code, 0, recovery.output);
      assert.equal((await run()).code, 0);
      await instance.query(db, sql.trim().replace(/;$/, ''));
      await insert(300);
      const after = await rows();
      assert.deepEqual(after.slice(0, 1), before);
      assert.equal(Number(after[1].points), 300);
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-exchange-capacity-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function gameCitizenMigrationChecks({ root, base, instance, check }) {
  const name = '20261130180000_game_citizen_visits';
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-game-citizens-'));
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const version of await readdir(source)) {
      if (version === 'migration_lock.toml' || version < name) {
        await cp(join(source, version), join(target, version), { recursive: true });
      }
    }
    await check('到访迁移保留既有校园，部分 DDL 可恢复并兼容旧版钱包写入', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      const baseline = await run();
      assert.equal(baseline.code, 0, baseline.output);
      const { userId } = await seedLedgerHistory(instance, db);
      await instance.query(db, `INSERT INTO game_campuses
        (user_id,rules_version,season,coins,vault_milli,settled_at,created_at)
        VALUES (?,'campus-v1','2026-11',260,1234,'2026-11-20','2026-11-20')`, [userId]);
      const rows = () => instance.query(db, 'SELECT user_id, coins, vault_milli, settled_at FROM game_campuses');
      const before = await rows();
      const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
      const candidate = join(target, name, 'migration.sql');
      await mkdir(dirname(candidate));
      await writeFile(candidate, `${sql}\nINVALID_GAME_DDL;`);
      assert.notEqual((await run()).code, 0);
      assert.equal((await instance.query(db, "SHOW TABLES LIKE 'game_visit_days'")).length, 1);
      assert.equal((await instance.query(db, "SHOW COLUMNS FROM game_campuses LIKE 'vault_remainder'")).length, 1);
      await assertFailedHistoryBlocksDeploy(instance, db, run);
      await writeFile(candidate, sql);
      const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
        'migrate', 'resolve', '--rolled-back', name, '--config', config],
      { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
      assert.equal(resolved.code, 0, resolved.output);
      const upgraded = await run();
      assert.equal(upgraded.code, 0, upgraded.output);
      assert.deepEqual(await rows(), before);
      await instance.query(db, 'UPDATE game_campuses SET coins = coins + 5 WHERE user_id = ?', [userId]);
      assert.equal((await rows())[0].coins, 265n);
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-citizens-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function gameExchangeMigrationChecks({ root, base, instance, check }) {
  const name = '20261129120000_game_exchanges';
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-game-exchanges-'));
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, name, 'migration.sql');
  const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const version of await readdir(source)) {
      if (version === 'migration_lock.toml' || version < name) {
        await cp(join(source, version), join(target, version), { recursive: true });
      }
    }
    await check('兑换迁移在已填充校园上失败后可向前恢复，旧版钱包读写可继续', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      assert.equal((await run()).code, 0);
      const { userId, now } = await seedLedgerHistory(instance, db);
      await instance.query(db, `INSERT INTO game_campuses
        (user_id,rules_version,season,coins,vault_milli,settled_at,created_at)
        VALUES (?,'campus-v1','2026-11',175,0,?,?)`, [userId, now, now]);
      const history = await snapshotLedgerHistory(instance, db);
      await mkdir(dirname(candidate));
      await writeFile(candidate, sql + '\nINVALID_GAME_EXCHANGE_DDL;\n');
      assert.notEqual((await run()).code, 0);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM game_exchanges'), []);
      await assertFailedHistoryBlocksDeploy(instance, db, run);
      await writeFile(candidate, sql);
      const recovery = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
        'migrate', 'resolve', '--applied', name, '--config', config],
      { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
      assert.equal(recovery.code, 0, recovery.output);
      assert.equal((await run()).code, 0);
      await instance.query(db, sql.trim().replace(/;$/, ''));
      assert.equal(Number((await instance.query(db, 'SELECT coins FROM game_campuses WHERE user_id = ?', [userId]))[0].coins), 175);
      await instance.query(db, 'UPDATE game_campuses SET coins = coins + 5 WHERE user_id = ?', [userId]);
      assert.equal(Number((await instance.query(db, 'SELECT coins FROM game_campuses WHERE user_id = ?', [userId]))[0].coins), 180);
      assert.equal(await snapshotLedgerHistory(instance, db), history);
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-exchanges-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function gameMutationMigrationChecks({ root, base, instance, check }) {
  const name = '20261128120000_game_building_mutations';
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-game-mutations-'));
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const version of await readdir(source)) {
      if (version === 'migration_lock.toml' || version < name) {
        await cp(join(source, version), join(target, version), { recursive: true });
      }
    }
    await check('建筑合成迁移保留已有校园、余额、来源和账目，重复部署不变', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      const baseRun = await run();
      assert.equal(baseRun.code, 0, baseRun.output);
      const fixture = await seedLedgerHistory(instance, db);
      const id = ledgerId();
      const now = '2026-11-20 02:00:00.000';
      await instance.query(db, `INSERT INTO game_campuses (user_id,rules_version,season,coins,settled_at,created_at)
        VALUES (?,'campus-v1','2026-11',123,?,?)`, [fixture.userId, now, now]);
      await instance.query(db, `INSERT INTO game_buildings (id,user_id,family,level,tile_x,tile_y,source_entry_id,created_at)
        VALUES (?,?,'club',1,0,0,?,?)`, [ledgerId(), fixture.userId, id, now]);
      await instance.query(db, 'INSERT INTO game_build_sources VALUES (?,?,?,?)', [fixture.userId, id, '2026-11-20', now]);
      const tables = ['game_campuses', 'game_buildings', 'game_build_sources'];
      const before = await Promise.all(tables.map((table) => instance.query(db, `SELECT * FROM ${table}`)));
      const history = await snapshotLedgerHistory(instance, db);
      await cp(join(source, name), join(target, name), { recursive: true });
      for (let repeat = 0; repeat < 2; repeat++) {
        const upgraded = await run();
        assert.equal(upgraded.code, 0, upgraded.output);
      }
      assert.deepEqual(await Promise.all(tables.map((table) => instance.query(db, `SELECT * FROM ${table}`))), before);
      assert.equal(await snapshotLedgerHistory(instance, db), history);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM game_citizens'), []);
      assert.deepEqual(await instance.query(db, 'SELECT * FROM game_requests'), []);
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-mutations-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

const indexMigration = '20261125140000_ledger_entries_created_at_idx';
const createdAtIndex = 'ledger_entries_user_id_created_at_id_idx';

/** 补建查询索引：在已有账目上原子加索引，DDL 已提交后失败可向前恢复，旧服务写入不受影响。 */
export async function gameIndexMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-game-index-'));
  const source = join(root, 'prisma/migrations');
  const target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts');
  const candidate = join(target, indexMigration, 'migration.sql');
  const sql = await readFile(join(source, indexMigration, 'migration.sql'), 'utf8');
  const indexColumns = (db) => instance.query(db, `SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'ledger_entries' AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`, [db, createdAtIndex]);
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < indexMigration) await cp(join(source, name), join(target, name), { recursive: true });
    }
    for (const failAfterDdl of [false, true]) await check(failAfterDdl
      ? '补建索引迁移：DDL 已提交后失败，核对结构并向前恢复'
      : '补建索引迁移：保留已有账目、旧服务写入兼容及重复部署', async () => {
      const db = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      const run = () => migrate({ root, config, env });
      const baseline = await run();
      assert.equal(baseline.code, 0, baseline.output);
      const fixture = await seedLedgerHistory(instance, db);
      const history = await snapshotLedgerHistory(instance, db);
      const entries = await instance.query(db, 'SELECT * FROM ledger_entries ORDER BY id');
      assert.equal((await indexColumns(db)).length, 0);
      await mkdir(dirname(candidate));
      try {
        await writeFile(candidate, failAfterDdl ? `${sql}\nINVALID_GAME_INDEX_DDL;\n` : sql);
        const first = await run();
        if (failAfterDdl) {
          assert.notEqual(first.code, 0);
          await assertFailedHistoryBlocksDeploy(instance, db, run);
          await writeFile(candidate, sql);
          const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
            'migrate', 'resolve', '--applied', indexMigration, '--config', config],
          { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
          assert.equal(resolved.code, 0, resolved.output);
        } else assert.equal(first.code, 0, first.output);
        assert.deepEqual((await indexColumns(db)).map(({ name }) => name), ['user_id', 'created_at', 'id']);
        assert.equal(await snapshotLedgerHistory(instance, db), history);
        assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries ORDER BY id'), entries);
        // 旧服务仍按原列写入账目。
        await instance.query(db, `INSERT INTO ledger_entries
          (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        const applied = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
        assert.equal((await run()).code, 0);
        assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), applied);
      } finally {
        await rm(dirname(candidate), { recursive: true, force: true });
      }
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-game-index-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function gameChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { GAME_CLOCK, GAME_WEATHER_READS, databaseNow } = await code('game/game-runtime.js');
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const runtime = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), GAME_ENABLED: 'true', ENGAGEMENT_ENABLED: 'false',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
  };
  const previous = Object.fromEntries(Object.keys(runtime).map((key) => [key, process.env[key]]));
  Object.assign(process.env, runtime);
  // 北京时间 2026-11-20 10:00；null 表示改用数据库真实时间。
  const clock = { now: new Date('2026-11-20T02:00:00.000Z') };
  const weatherTransactions = new WeakSet();
  const apps = [];
  try {
    const open = async () => {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) })
        .overrideProvider(GAME_CLOCK).useValue(async (tx) => {
          if (!weatherTransactions.has(tx)) await clock.gate?.(tx);
          return clock.now ?? databaseNow(tx);
        })
        .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true, installmentsEnabled: true })
        .compile();
      const app = module.createNestApplication();
      apps.push(app);
      app.useLogger(false);
      configureApp(app);
      await app.init();
      const weatherReads = app.get(GAME_WEATHER_READS);
      const read = weatherReads.$transaction.bind(weatherReads);
      weatherReads.$transaction = (work, options) => read((tx) => {
        weatherTransactions.add(tx);
        return work(tx);
      }, options);
      return app;
    };
    const app = await open();
    const peer = await open();
    const prisma = app.get(PrismaService);
    const password = 'test-only game fixture';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['game_owner', 'game_racer', 'game_full', 'game_installment', 'game_first_a', 'game_first_b', 'game_history',
      'game_exchanger', 'game_exchange_peer', 'game_exchange_ack', 'game_visits', 'game_workers', 'game_weather',
      'game_empty', 'game_legacy', 'game_empty_weather', 'game_legacy_vault',
      'game_season_mixed', 'game_season_failure', 'game_season_empty']
      .map((account) => ({ id: ledgerId(), account, passwordHash }));
    await prisma.user.createMany({ data: users });
    const [owner, racer, full, installer, firstA, firstB, historian, exchanger, exchangePeer, exchangeAck, visitorHost, employer,
      weatherOwner, emptyOwner, legacyOwner, emptyWeatherOwner, legacyVaultOwner, seasonMixed, seasonFailure, seasonEmpty] = users;
    const categories = {};
    for (const user of users) {
      categories[user.id] = {};
      for (const [name, icon] of [['餐饮', 'food'], ['出行', 'transport'], ['学习', 'study']]) {
        const id = ledgerId();
        await prisma.category.create({ data: { id, userId: user.id, name, icon, direction: 'expense' } });
        categories[user.id][icon] = id;
      }
    }
    const http = request(app.getHttpServer());
    const tokens = {};
    for (const user of users) {
      const login = await http.post('/auth/login').set('Idempotency-Key', ledgerKey()).send({ account: user.account, password }).expect(200);
      tokens[user.id] = `Bearer ${login.body.data.token}`;
    }
    const campus = (user, client = http) => client.get('/game/campus').set('Authorization', tokens[user.id]);
    const sync = (user, client = http) => client.post('/game/builds/sync').set('Authorization', tokens[user.id]);
    const entry = async (user, icon, createdAt, amountMinor = 500) => {
      const id = ledgerId();
      await instance.query(db, `INSERT INTO ledger_entries
        (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
        VALUES (?,?,?,'expense',?,?,?,?)`,
      [id, user.id, amountMinor, icon ? categories[user.id][icon] : null, '2026-11-19', utc(createdAt), utc(createdAt)]);
      return id;
    };
    const count = async (table, user) =>
      Number((await instance.query(db, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [user.id]))[0].n);
    const at = (iso) => new Date(iso);
    // 原始驱动会按本机时区转换 Date；账目时间与 Prisma 一样以 UTC 文本写入。
    const utc = (value) => value.toISOString().replace('T', ' ').replace('Z', '');

    await check('不同账号经两个实例同时首次访问：两个事务都读到启用记录为空，仍均返回 200，启用记录只写一次', async () => {
      assert.equal(Number((await instance.query(db, 'SELECT COUNT(*) AS n FROM game_control'))[0].n), 0);
      let arrived = 0;
      let release;
      const together = new Promise((resolveGate) => { release = resolveGate; });
      // 兜底：若只有一个事务到达，不让测试卡到事务超时，交给下面的断言报告。
      const fallback = setTimeout(() => release(), 3000);
      clock.gate = async (tx) => {
        // 先在本事务里读一次（为空），建立 REPEATABLE READ 快照；两个事务都读到空后才继续写入启用记录。
        await tx.$queryRaw`SELECT COUNT(*) AS n FROM game_control`;
        arrived += 1;
        if (arrived === 2) release();
        await together;
      };
      let results;
      try {
        results = await Promise.all([campus(firstA), campus(firstB, request(peer.getHttpServer()))]);
      } finally {
        clock.gate = undefined;
        clearTimeout(fallback);
      }
      assert.equal(arrived, 2);
      for (const result of results) {
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.headers['cache-control'], 'no-store');
      }
      assert.equal(Number((await instance.query(db, 'SELECT COUNT(*) AS n FROM game_control'))[0].n), 1);
      assert.equal(await count('game_campuses', firstA), 1);
      assert.equal(await count('game_campuses', firstB), 1);
    });

    await check('首次读取自动建档且并发只建一次，启用时刻固定', async () => {
      await http.get('/game/campus').expect(401);
      const results = await Promise.all([campus(owner), campus(owner, request(peer.getHttpServer())), campus(owner), campus(owner)]);
      for (const result of results) {
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.headers['cache-control'], 'no-store');
      }
      const snapshot = results[0].body.data;
      assert.deepEqual({ ...snapshot, serverNow: undefined, citizens: undefined }, {
        rulesVersion: 'campus-v2', businessDay: '2026-11-20', serverNow: undefined, season: '2026-11', seasonScore: 0,
        coins: 200, vault: { amount: 0, cap: 100 }, land: { columns: 5, rows: 6 }, buildings: [], citizens: undefined,
        quota: { used: 0, limit: 5 }, weather: 'cloudy', streakDays: 0, exchange: { available: false, weekRemaining: 300 },
        seasonHistoryAvailable: true, settledSeason: null,
      });
      assert.equal(snapshot.citizens.length, 1);
      assert.equal(snapshot.citizens[0].status, 'visitor');
      assert.ok(results.every((result) => result.body.data.citizens[0].id === snapshot.citizens[0].id));
      assert.equal(await count('game_campuses', owner), 1);
      const control = await instance.query(db,
        "SELECT DATE_FORMAT(started_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS startedAt FROM game_control");
      assert.equal(control.length, 1);
      assert.equal(new Date(control[0].startedAt).getTime(), clock.now.getTime());
    });

    let ownerEntries;
    await check('启用前的账目不补建；当天前 5 笔按创建顺序建楼，第 6 笔起不建，重复补建为空', async () => {
      await entry(owner, 'food', at('2026-11-20T01:59:59.999Z'));
      ownerEntries = [];
      for (const [index, icon] of ['food', 'transport', 'study', null, 'food', 'food', 'transport'].entries()) {
        ownerEntries.push(await entry(owner, icon, at(`2026-11-20T02:0${index + 1}:00.000Z`), 100 * (index + 1)));
      }
      const first = (await sync(owner).expect(200)).body.data;
      assert.deepEqual(first.built.map(({ entry: value }) => value.id), ownerEntries.slice(0, 5));
      assert.deepEqual(first.built.map(({ building }) => building.family), ['canteen', 'bike_shed', 'library', 'club', 'canteen']);
      assert.deepEqual(first.built.map(({ building }) => building.tile), [0, 1, 2, 3, 4].map((x) => ({ x, y: 0 })));
      assert.deepEqual(first.built[3].entry, {
        id: ownerEntries[3], direction: 'expense', amount: '4.00', categoryName: null, occurredOn: '2026-11-19',
      });
      assert.equal(first.built[0].entry.categoryName, '餐饮');
      assert.equal(first.landFull, false);
      assert.deepEqual(first.campus.quota, { used: 5, limit: 5 });
      assert.equal(first.campus.seasonScore, 5);
      assert.equal(first.campus.buildings.length, 5);
      const again = (await sync(owner).expect(200)).body.data;
      assert.deepEqual(again.built, []);
      assert.equal(await count('game_build_sources', owner), 5);
    });

    await check('北京时间零点跨日：昨天剩余账目不再补建，零点前后各归各日', async () => {
      clock.now = at('2026-11-20T16:00:30.000Z');
      const beforeMidnight = await entry(owner, 'study', at('2026-11-20T15:59:59.999Z'));
      const afterMidnight = await entry(owner, 'study', at('2026-11-20T16:00:00.000Z'));
      const result = (await sync(owner).expect(200)).body.data;
      assert.deepEqual(result.built.map(({ entry: value }) => value.id), [afterMidnight]);
      assert.equal(result.campus.businessDay, '2026-11-21');
      assert.deepEqual(result.campus.quota, { used: 1, limit: 5 });
      const sources = await instance.query(db, 'SELECT entry_id FROM game_build_sources WHERE user_id = ?', [owner.id]);
      assert.ok(!sources.some(({ entry_id: id }) => [beforeMidnight, ownerEntries[5], ownerEntries[6]].includes(id)));
    });

    await check('并发补建不超额，同一账目只建一次', async () => {
      for (let index = 0; index < 7; index += 1) await entry(racer, 'food', at(`2026-11-20T16:1${index}:00.000Z`));
      const results = await Promise.all(Array.from({ length: 6 }, (_, index) =>
        sync(racer, index % 2 ? request(peer.getHttpServer()) : http)));
      for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(results.reduce((sum, result) => sum + result.body.data.built.length, 0), 5);
      assert.equal(await count('game_buildings', racer), 5);
      assert.equal(await count('game_build_sources', racer), 5);
      const quota = await instance.query(db, 'SELECT used FROM game_daily_quotas WHERE user_id = ?', [racer.id]);
      assert.deepEqual(quota.map(({ used }) => Number(used)), [5]);
    });

    await check('楼被删除（合成或拆除）或账目被删除后，不会重建也不会拆楼', async () => {
      const [gone] = await instance.query(db, 'SELECT id, source_entry_id FROM game_buildings WHERE user_id = ? ORDER BY tile_x LIMIT 1', [owner.id]);
      await instance.query(db, 'DELETE FROM game_buildings WHERE id = ?', [gone.id]);
      await instance.query(db, 'DELETE FROM ledger_entries WHERE id = ?', [ownerEntries[1]]);
      const result = (await sync(owner).expect(200)).body.data;
      assert.deepEqual(result.built, []);
      assert.equal(result.campus.buildings.length, 5);
      assert.ok(result.campus.buildings.every(({ id }) => id !== gone.id));
      const kept = await instance.query(db, 'SELECT id FROM game_buildings WHERE source_entry_id = ?', [ownerEntries[1]]);
      assert.equal(kept.length, 1);
    });

    await check('地块已满：只建到满为止，剩余次数不消耗', async () => {
      await campus(full).expect(200);
      let tile = 0;
      for (let y = 0; y < 6; y += 1) {
        for (let x = 0; x < 5; x += 1) {
          if (x === 4 && y === 5) continue;
          await instance.query(db, `INSERT INTO game_buildings (id,user_id,family,level,tile_x,tile_y,created_at)
            VALUES (?,?,'club',1,?,?,?)`, [ledgerId(), full.id, x, y, utc(clock.now)]);
          tile += 1;
        }
      }
      assert.equal(tile, 29);
      for (let index = 0; index < 3; index += 1) await entry(full, 'transport', at(`2026-11-20T16:2${index}:00.000Z`));
      const first = (await sync(full).expect(200)).body.data;
      assert.deepEqual(first.built.map(({ building }) => building.tile), [{ x: 4, y: 5 }]);
      assert.equal(first.landFull, true);
      assert.deepEqual(first.campus.quota, { used: 1, limit: 5 });
      const second = (await sync(full).expect(200)).body.data;
      assert.deepEqual(second.built, []);
      assert.equal(second.landFull, true);
      assert.deepEqual(second.campus.quota, { used: 1, limit: 5 });
    });

    await check('账号隔离：只看到、只补建本人的楼', async () => {
      const mine = (await campus(racer).expect(200)).body.data.buildings.map(({ id }) => id);
      const owned = await instance.query(db, 'SELECT id FROM game_buildings WHERE user_id = ?', [racer.id]);
      assert.deepEqual(new Set(mine), new Set(owned.map(({ id }) => id)));
      assert.equal(await count('game_buildings', installer), 0);
    });

    await check('分期一次创建多期只建首期（真实分期接口与数据库时钟）', async () => {
      clock.now = null;
      await http.post('/ledger/installments').set('Authorization', tokens[installer.id]).set('Idempotency-Key', ledgerKey())
        .send({ totalAmount: '90.00', periodCount: 3, firstOccurredOn: '2026-11-20', categoryId: categories[installer.id].study })
        .expect(201);
      assert.equal(Number((await instance.query(db, 'SELECT COUNT(*) AS n FROM ledger_entries WHERE user_id = ?', [installer.id]))[0].n), 3);
      const result = (await sync(installer).expect(200)).body.data;
      assert.equal(result.built.length, 1);
      assert.equal(result.built[0].building.family, 'library');
      const [first] = await instance.query(db,
        'SELECT original_entry_id FROM ledger_installment_periods WHERE user_id = ? AND period_index = 1', [installer.id]);
      assert.equal(result.built[0].entry.id, first.original_entry_id);
      assert.deepEqual((await sync(installer).expect(200)).body.data.built, []);
    });

    await check('补建候选查询走创建时间索引：2 万条历史账目不被逐条读取', async () => {
      const { buildCandidatesQuery } = await code('game/game.service.js');
      const historyStart = at('2026-10-01T00:00:00.000Z').getTime();
      for (let batch = 0; batch < 20; batch += 1) {
        const rows = [];
        const values = [];
        for (let index = 0; index < 1000; index += 1) {
          const createdAt = utc(new Date(historyStart + (batch * 1000 + index) * 60000));
          rows.push("(?,?,100,'expense',NULL,'2026-10-01',?,?)");
          values.push(ledgerId(), historian.id, createdAt, createdAt);
        }
        await instance.query(db, `INSERT INTO ledger_entries
          (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at) VALUES ${rows.join(',')}`, values);
      }
      // 北京时间 2026-11-21 当天的 2 笔。
      for (const minute of [10, 11]) await entry(historian, 'food', at(`2026-11-21T02:${minute}:00.000Z`));
      await instance.query(db, 'ANALYZE TABLE ledger_entries');
      const query = buildCandidatesQuery(historian.id, at('2026-11-20T16:00:00.000Z'), at('2026-11-21T16:00:00.000Z'), 5);
      const [plan] = await prisma.$queryRawUnsafe(`EXPLAIN ANALYZE ${query.sql}`, ...query.values);
      const text = String(Object.values(plan)[0]);
      const access = text.split('\n').find((line) => / on e using /.test(line));
      assert.ok(access?.includes(`using ${createdAtIndex}`), text);
      const read = Number(/actual time=[^)]*?rows=(\d+)/.exec(access)?.[1]);
      assert.ok(read <= 2, `ledger_entries 实际读取 ${read} 行：\n${text}`);
      assert.equal((await prisma.$queryRawUnsafe(query.sql, ...query.values)).length, 2);
    });

    const otherHttp = request(peer.getHttpServer());
    const merge = (user, ids, key = ledgerKey(), client = http) =>
      client.post('/game/merges').set('Authorization', tokens[user.id]).set('Idempotency-Key', key)
        .send({ buildingIds: ids });
    const demolish = (user, id, key = ledgerKey(), client = http) =>
      client.delete(`/game/buildings/${id}`).set('Authorization', tokens[user.id]).set('Idempotency-Key', key);
    const addBuilding = async (user, level, x, y = 0, family = 'club') => {
      const id = ledgerId();
      await prisma.gameBuilding.create({
        data: { id, userId: user.id, family, level, tileX: x, tileY: y, createdAt: clock.now },
      });
      return id;
    };
    const campusData = async (user) => (await campus(user).expect(200)).body.data;
    const codeOf = (result) => result.body.error.code;
    // 跟随真实日期，避免后台清理把新测例的回执当成历史数据。
    clock.now = new Date();

    let keeper;
    let removed;
    let staff;
    let mergeKey;
    let originalMerge;
    await check('两个实例并发合成，只扣一次；保留行优先靠前楼与最早派工员工', async () => {
      keeper = await addBuilding(firstA, 2, 4);
      removed = await addBuilding(firstA, 2, 0, 1);
      staff = [keeper, removed, keeper, removed].map((buildingId, index) => ({
        id: ledgerId(), userId: firstA.id, templateKey: ['lin-xiaoman', 'chen-yu', 'zhou-ziran', 'xu-qinghe'][index], status: 'resident',
        buildingId, visitDay: at('2026-11-20T00:00:00Z'), residentAt: clock.now,
        assignedAt: new Date(clock.now.getTime() + index),
      }));
      await prisma.gameCitizen.deleteMany({ where: { userId: firstA.id, status: 'visitor' } });
      await prisma.gameCitizen.createMany({ data: staff });
      const keys = [ledgerKey(), ledgerKey()];
      const results = await Promise.all([merge(firstA, [removed, keeper], keys[0]),
        merge(firstA, [keeper, removed], keys[1], otherHttp)]);
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
      const winner = results.findIndex((result) => result.status === 200);
      mergeKey = keys[winner];
      originalMerge = results[winner].body.data;
      assert.equal(codeOf(results[1 - winner]), 'GAME_MERGE_INVALID');
      assert.equal(results[winner].headers['cache-control'], 'no-store');
      assert.deepEqual(originalMerge.building, {
        id: keeper, family: 'club', level: 3, tile: { x: 4, y: 0 }, staff: staff.slice(0, 2).map(({ id }) => id), hourlyRate: 22,
      });
      assert.deepEqual(originalMerge.campus.buildings, [originalMerge.building]);
      assert.equal(originalMerge.campus.coins, 50);
      assert.equal(await count('game_requests', firstA), 1);
      for (const [index, fixture] of staff.entries()) {
        const worker = await prisma.gameCitizen.findUniqueOrThrow({ where: { id: fixture.id } });
        assert.equal(worker.buildingId, index < 2 ? keeper : null);
        assert.deepEqual(worker.assignedAt, index < 2 ? fixture.assignedAt : null);
      }
    });

    await check('两个实例并发拆除，同一栋只返还一次；原合成键反序重放得到首个快照', async () => {
      const keys = [ledgerKey(), ledgerKey()];
      const results = await Promise.all([demolish(firstA, keeper, keys[0]), demolish(firstA, keeper, keys[1], otherHttp)]);
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
      const success = results.find((result) => result.status === 200).body.data;
      assert.equal(success.refunded, 60);
      assert.equal(success.campus.coins, 110);
      assert.deepEqual(success.campus.buildings, []);
      assert.equal(codeOf(results.find((result) => result.status === 409)), 'GAME_BUILDING_INVALID');
      assert.deepEqual((await merge(firstA, [keeper, removed], mergeKey).expect(200)).body.data, originalMerge);
      assert.equal(codeOf(await demolish(firstA, keeper, mergeKey).expect(409)), 'IDEMPOTENCY_CONFLICT');
      assert.equal(await prisma.gameCitizen.count({ where: { userId: firstA.id, buildingId: null, assignedAt: null } }), 4);
      assert.equal(await count('game_requests', firstA), 2);
    });

    const invite = (user, id, key = ledgerKey(), client = http) => client.post(`/game/citizens/${id}/residence`)
      .set('Authorization', tokens[user.id]).set('Idempotency-Key', key);
    const job = (user, id, buildingId, client = http) => client.put(`/game/citizens/${id}/job`)
      .set('Authorization', tokens[user.id]).set('Idempotency-Key', ledgerKey()).send({ buildingId });
    const collect = (user, key = ledgerKey(), client = http) => client.post('/game/collect')
      .set('Authorization', tokens[user.id]).set('Idempotency-Key', key);

    await check('空楼从补建时刻起计产，合成和拆除以操作时刻分段，重复读取和领取不重复计算', async () => {
      const saved = clock.now;
      try {
        clock.now = at('2026-12-04T01:00:00.000Z');
        await campus(emptyOwner).expect(200);
        await entry(emptyOwner, 'food', clock.now);
        await entry(emptyOwner, 'food', clock.now);
        clock.now = at('2026-12-04T02:00:00.000Z');
        const { built, campus: initial } = (await sync(emptyOwner).expect(200)).body.data;
        assert.equal(initial.vault.amount, 0);
        assert.deepEqual(built.map(({ building }) => building.hourlyRate), [4, 4]);
        assert.deepEqual(built.map(({ building }) => building), initial.buildings);
        const [first, second] = built.map(({ building }) => building.id);

        clock.now = at('2026-12-04T02:30:00.000Z');
        const readings = await Promise.all([campus(emptyOwner).expect(200), campus(emptyOwner, otherHttp).expect(200)]);
        assert.deepEqual(readings.map(({ body }) => body.data.vault.amount), [4, 4]);
        clock.now = at('2026-12-04T03:00:00.000Z');
        const merged = (await merge(emptyOwner, [first, second]).expect(200)).body.data;
        assert.equal(merged.campus.vault.amount, 8);
        assert.deepEqual(merged.campus.buildings, [merged.building]);
        assert.equal(merged.building.hourlyRate, 5);

        clock.now = at('2026-12-04T04:00:00.000Z');
        const demolished = (await demolish(emptyOwner, first).expect(200)).body.data;
        assert.equal(demolished.campus.vault.amount, 13);
        assert.deepEqual(demolished.campus.buildings, []);
        clock.now = at('2026-12-04T05:00:00.000Z');
        const claims = await Promise.all([collect(emptyOwner).expect(200), collect(emptyOwner, ledgerKey(), otherHttp).expect(200)]);
        assert.deepEqual(claims.map(({ body }) => body.data.collected).sort((a, b) => a - b), [0, 13]);
        assert.equal((await campusData(emptyOwner)).vault.amount, 0);
      } finally {
        clock.now = saved;
      }
    });

    await check('旧校园只结算历史派工产量，升级后空楼参与并保留毫币余数', async () => {
      const saved = clock.now;
      try {
        const initial = at('2026-12-04T02:00:00.000Z');
        clock.now = initial;
        await prisma.gameCampus.create({ data: { userId: legacyOwner.id, rulesVersion: 'campus-v1', season: '2026-12',
          coins: 200n, vaultMilli: 1234n, vaultRemainder: 123, settledAt: initial, createdAt: initial } });
        const staffed = await addBuilding(legacyOwner, 1, 0, 0, 'canteen');
        await addBuilding(legacyOwner, 1, 1);
        await prisma.gameCitizen.create({ data: { id: ledgerId(), userId: legacyOwner.id, templateKey: 'lin-xiaoman',
          status: 'resident', visitDay: at('2026-12-04T00:00:00.000Z'), residentAt: initial, assignedAt: initial, buildingId: staffed } });
        clock.now = at('2026-12-04T03:00:00.000Z');
        const upgraded = await campusData(legacyOwner);
        assert.equal(upgraded.rulesVersion, 'campus-v2');
        assert.equal(upgraded.vault.amount, 10);
        assert.deepEqual(upgraded.buildings.map(({ hourlyRate }) => hourlyRate), [9, 4]);

        const progress = () => prisma.gameCampus.findUniqueOrThrow({ where: { userId: legacyOwner.id },
          select: { vaultMilli: true, vaultRemainder: true } });
        clock.now = at('2026-12-04T03:00:00.001Z');
        await campus(legacyOwner).expect(200);
        assert.deepEqual(await progress(), { vaultMilli: 10234n, vaultRemainder: 13123 });
        clock.now = at('2026-12-04T04:00:00.000Z');
        await campus(legacyOwner).expect(200);
        assert.deepEqual(await progress(), { vaultMilli: 23234n, vaultRemainder: 123 });
      } finally {
        clock.now = saved;
      }
    });

    await check('旧金库超出 100 币的存量停止新增，两个实例并发只完整领取一次', async () => {
      const saved = clock.now;
      try {
        const initial = at('2026-12-04T02:00:00.000Z');
        clock.now = initial;
        await prisma.gameCampus.create({ data: { userId: legacyVaultOwner.id, rulesVersion: 'campus-v1', season: '2026-12',
          coins: 200n, vaultMilli: 98000n, settledAt: initial, createdAt: initial } });
        const buildingId = await addBuilding(legacyVaultOwner, 1, 0, 0, 'canteen');
        await prisma.gameCitizen.create({ data: { id: ledgerId(), userId: legacyVaultOwner.id, templateKey: 'lin-xiaoman',
          status: 'resident', visitDay: at('2026-12-04T00:00:00.000Z'), residentAt: initial, assignedAt: initial, buildingId } });
        clock.now = at('2026-12-04T03:00:00.000Z');
        assert.deepEqual((await campusData(legacyVaultOwner)).vault, { amount: 107, cap: 100 });
        clock.now = at('2026-12-04T04:00:00.000Z');
        assert.deepEqual((await campusData(legacyVaultOwner)).vault, { amount: 107, cap: 100 });
        const claims = await Promise.all([collect(legacyVaultOwner).expect(200), collect(legacyVaultOwner, ledgerKey(), otherHttp).expect(200)]);
        assert.deepEqual(claims.map(({ body }) => body.data.collected).sort((a, b) => a - b), [0, 107]);
        const claimed = await campusData(legacyVaultOwner);
        assert.equal(claimed.coins, 307);
        assert.deepEqual(claimed.vault, { amount: 0, cap: 100 });
        clock.now = at('2026-12-05T04:00:00.000Z');
        assert.deepEqual((await campusData(legacyVaultOwner)).vault, { amount: 100, cap: 100 });
      } finally {
        clock.now = saved;
      }
    });

    await check('五档空楼在四种天气下的快照产率与 MySQL 实际入库一致，空楼满库封顶', async () => {
      const saved = clock.now;
      try {
        clock.now = at('2026-12-04T02:00:00.000Z');
        await campus(emptyWeatherOwner).expect(200);
        for (const level of [1, 2, 3, 4, 5]) await addBuilding(emptyWeatherOwner, level, level - 1);
        const budgetKey = { userId: emptyWeatherOwner.id, period: 'month', startOn: at('2026-12-01T00:00:00.000Z') };
        const assertWeather = async (weather, hourlyRates, vaultMilli) => {
          const current = await campusData(emptyWeatherOwner);
          assert.equal(current.weather, weather);
          assert.deepEqual(current.buildings.map(({ hourlyRate }) => hourlyRate), hourlyRates);
          const stored = await prisma.gameCampus.findUniqueOrThrow({ where: { userId: emptyWeatherOwner.id } });
          assert.equal(stored.vaultMilli, vaultMilli);
          assert.equal(stored.vaultRemainder, null);
        };
        clock.now = at('2026-12-04T02:30:00.000Z');
        await assertWeather('cloudy', [4, 5, 6, 8, 10], 16500n);
        await prisma.budget.create({ data: { ...budgetKey, amountMinor: 10000n, version: 1 } });
        clock.now = at('2026-12-04T03:00:00.000Z');
        await assertWeather('sunny', [4.4, 5.5, 6.6, 8.8, 11], 34650n);
        const id = await entry(emptyWeatherOwner, 'food', clock.now, 8000);
        await prisma.ledgerEntry.update({ where: { id }, data: { occurredOn: at('2026-12-04T00:00:00.000Z') } });
        clock.now = at('2026-12-04T03:30:00.000Z');
        await assertWeather('overcast', [4, 5, 6, 8, 10], 51150n);
        await prisma.budget.update({ where: { userId_period_startOn: budgetKey }, data: { amountMinor: 7999n } });
        clock.now = at('2026-12-04T04:00:00.000Z');
        await assertWeather('rainy', [3.6, 4.5, 5.4, 7.2, 9], 66000n);
        clock.now = at('2026-12-06T06:00:00.000Z');
        await assertWeather('rainy', [3.6, 4.5, 5.4, 7.2, 9], 100000n);
      } finally {
        clock.now = saved;
      }
    });

    await check('连续六天到访三位，两个实例当天只生成一次，午夜换访客且入住者保留', async () => {
      const saved = clock.now;
      clock.now = at('2026-12-01T15:59:59.999Z');
      try {
        await prisma.activityDay.createMany({ data: ['11-26', '11-27', '11-28', '11-29', '11-30', '12-01'].map((suffix) => ({
          userId: visitorHost.id, businessDay: at(`2026-${suffix}T00:00:00Z`), rulesVersion: 'points-v1',
        })) });
        const [read, build] = await Promise.all([campus(visitorHost, otherHttp).expect(200), sync(visitorHost).expect(200)]);
        const snapshot = read.body.data;
        assert.equal(snapshot.streakDays, 6);
        assert.equal(snapshot.citizens.length, 3);
        assert.deepEqual(build.body.data.campus.citizens, snapshot.citizens);
        assert.equal(await count('game_visit_days', visitorHost), 1);
        const [guest, stale] = snapshot.citizens;
        assert.equal(codeOf(await invite(firstB, guest.id).expect(409)), 'GAME_CITIZEN_INVALID');
        assert.equal(codeOf(await job(visitorHost, guest.id, null).expect(409)), 'GAME_CITIZEN_INVALID');
        const key = ledgerKey();
        const [join, repeat] = await Promise.all([invite(visitorHost, guest.id, key).expect(200),
          invite(visitorHost, guest.id, key, otherHttp).expect(200)]);
        assert.deepEqual(join.body.data, repeat.body.data);
        assert.equal(join.body.data.citizen.status, 'resident');
        assert.equal(join.body.data.campus.coins, 200);
        assert.equal((await campusData(visitorHost)).citizens.length, 3);
        clock.now = at('2026-12-01T16:00:00.000Z');
        assert.deepEqual((await invite(visitorHost, guest.id, key, otherHttp).expect(200)).body.data, join.body.data);
        assert.equal(codeOf(await invite(visitorHost, stale.id).expect(409)), 'GAME_CITIZEN_INVALID');
        const next = (await sync(visitorHost).expect(200)).body.data.campus;
        assert.equal(next.businessDay, '2026-12-02');
        assert.deepEqual(next.citizens.filter(({ status }) => status === 'resident').map(({ id }) => id), [guest.id]);
        assert.equal(next.citizens.filter(({ status }) => status === 'visitor').length, 3);
        assert.ok(next.citizens.filter(({ status }) => status === 'visitor').every(({ id, templateKey }) =>
          !snapshot.citizens.some((prior) => prior.id === id) && templateKey !== guest.templateKey));
        assert.equal(await count('game_visit_days', visitorHost), 2);
      } finally {
        clock.now = saved;
      }
    });

    await check('同一岗位并发只分配一次，跨用户拒绝，换岗和拆楼只影响之后的产量，并发只领一次', async () => {
      const saved = clock.now;
      const start = at('2026-12-03T02:00:00.000Z');
      const advance = (hours) => { clock.now = new Date(start.getTime() + hours * 3_600_000); };
      advance(0);
      try {
        const canteen = await addBuilding(employer, 1, 0, 0, 'canteen');
        const store = await addBuilding(employer, 1, 1, 0, 'store');
        const foreign = await addBuilding(visitorHost, 1, 0, 0, 'canteen');
        await prisma.budget.create({ data: { userId: employer.id, period: 'month', startOn: at('2026-12-01T00:00:00Z'),
          amountMinor: 10_000n, version: 1 } });
        // 两位厨艺都是 5，同一岗位无论谁胜出都应每小时产 9.9 币。
        const workers = ['lin-xiaoman', 'yan-qiao'].map((templateKey) => ({ id: ledgerId(), userId: employer.id, templateKey,
          status: 'resident', visitDay: at('2026-12-03T00:00:00Z'), residentAt: start }));
        await prisma.gameCitizen.createMany({ data: workers });
        assert.equal(codeOf(await job(employer, workers[0].id, foreign).expect(409)), 'GAME_BUILDING_INVALID');
        assert.equal(codeOf(await job(visitorHost, workers[0].id, foreign).expect(409)), 'GAME_CITIZEN_INVALID');
        const jobs = await Promise.all([job(employer, workers[0].id, canteen), job(employer, workers[1].id, canteen, otherHttp)]);
        assert.deepEqual(jobs.map(({ status }) => status).sort(), [200, 409]);
        const winner = jobs.find(({ status }) => status === 200).body.data;
        assert.equal(codeOf(jobs.find(({ status }) => status === 409)), 'GAME_JOB_FULL');
        assert.equal(winner.citizen.matchScore, 5);
        assert.equal(winner.citizen.mood, 'happy');
        assert.equal(winner.campus.weather, 'sunny');
        assert.equal(winner.campus.buildings[0].hourlyRate, 9.9);
        assert.equal(winner.campus.vault.amount, 0);
        advance(1);
        const moved = (await job(employer, winner.citizen.id, store).expect(200)).body.data;
        assert.equal(moved.campus.vault.amount, 14);
        assert.equal(moved.campus.buildings[0].hourlyRate, 4.4);
        assert.equal(moved.campus.buildings[1].hourlyRate, winner.citizen.abilities.social === 4 ? 7.92 : 5.94);
        advance(2);
        const departed = (await job(employer, winner.citizen.id, null).expect(200)).body.data;
        const firstTotal = winner.citizen.abilities.social === 4 ? 26 : 24;
        assert.equal(departed.campus.vault.amount, firstTotal);
        assert.deepEqual(departed.campus.buildings.map(({ hourlyRate }) => hourlyRate), [4.4, 4.4]);
        assert.equal(departed.citizen.buildingId, null);
        assert.equal(departed.citizen.mood, null);
        const key = ledgerKey();
        const claims = await Promise.all([collect(employer, key).expect(200), collect(employer, ledgerKey(), otherHttp).expect(200)]);
        assert.deepEqual(claims.map(({ body }) => body.data.collected).sort((a, b) => a - b), [0, firstTotal]);
        assert.deepEqual((await collect(employer, key).expect(200)).body.data, claims[0].body.data);
        assert.equal((await campusData(employer)).coins, 200 + firstTotal);
        await job(employer, winner.citizen.id, canteen).expect(200);
        advance(202);
        const removed = (await demolish(employer, canteen).expect(200)).body.data;
        assert.equal(removed.campus.vault.amount, 100);
        assert.equal(removed.campus.citizens.find(({ id }) => id === winner.citizen.id).buildingId, null);
        assert.equal((await collect(employer).expect(200)).body.data.collected, 100);
        assert.equal((await campusData(employer)).coins, 305 + firstTotal);
        const decemberExpense = async (user, amount) => {
          const id = await entry(user, 'food', clock.now, amount);
          await prisma.ledgerEntry.update({ where: { id }, data: { occurredOn: at('2026-12-03T00:00:00Z') } });
        };
        await decemberExpense(visitorHost, 99_999);
        assert.equal((await campusData(employer)).weather, 'sunny');
        await decemberExpense(employer, 8000);
        assert.equal((await campusData(employer)).weather, 'overcast');
        await decemberExpense(employer, 2001);
        assert.equal((await campusData(employer)).weather, 'rainy');
      } finally {
        clock.now = saved;
      }
    });

    await check('天气聚合暂停时本人仍可记账、读预算及重放，跨月后按结算所在月重新读取天气', async () => {
      const originalNow = clock.now;
      clock.now = at('2026-11-30T15:59:59.999Z');
      const reads = app.get(GAME_WEATHER_READS);
      const originalRead = reads.$transaction;
      let startAggregate, resumeAggregate, paused = false, readsWithBudget = 0, pending;
      const started = new Promise((done) => { startAggregate = done; });
      const resumed = new Promise((done) => { resumeAggregate = done; });
      try {
        await prisma.budget.createMany({ data: [
          { userId: weatherOwner.id, period: 'month', startOn: at('2026-11-01T00:00:00Z'), amountMinor: 10_000n, version: 1 },
          { userId: weatherOwner.id, period: 'month', startOn: at('2026-12-01T00:00:00Z'), amountMinor: 0n, version: 1 },
        ] });
        const key = ledgerKey();
        const original = await collect(weatherOwner, key).expect(200);
        assert.equal(original.body.data.campus.weather, 'sunny');
        reads.$transaction = (work, options) => originalRead((tx) => {
          const wrapped = new Proxy(tx, { get(target, property, receiver) {
            if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
            return async (sql, ...args) => {
              if (sql?.sql?.includes('SUM(amount_minor)')) {
                readsWithBudget += 1;
                if (!paused) {
                  paused = true;
                  startAggregate();
                  await resumed;
                }
              }
              return target.$queryRaw(sql, ...args);
            };
          } });
          return work(wrapped);
        }, options);
        pending = campus(weatherOwner).timeout(10000).then((response) => response);
        await Promise.race([started, pending.then(({ status }) => { throw new Error(`天气聚合未暂停，HTTP ${status}`); }),
          delay(3000, null, { ref: false }).then(() => { throw new Error('未到达天气聚合'); })]);
        await http.post('/ledger/entries').set('Authorization', tokens[weatherOwner.id]).set('Idempotency-Key', ledgerKey())
          .send({ direction: 'expense', amount: '1.00', occurredOn: '2026-11-20' }).timeout(3500).expect(201);
        const budget = await http.get('/budgets?period=month&start=2026-11-01')
          .set('Authorization', tokens[weatherOwner.id]).timeout(3500).expect(200);
        assert.ok(Number(budget.body.data.progress.spent) >= 1);
        clock.now = at('2026-11-30T16:00:00.000Z');
        assert.deepEqual((await collect(weatherOwner, key).timeout(3500).expect(200)).body.data, original.body.data);
        resumeAggregate();
        const result = await pending;
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.data.businessDay, '2026-12-01');
        assert.equal(result.body.data.weather, 'overcast');
        assert.equal(readsWithBudget, 2);
      } finally {
        resumeAggregate();
        reads.$transaction = originalRead;
        await pending?.catch(() => {});
        clock.now = originalNow;
      }
    });

    await check('越权、相同楼、种类或等级不同、满级、余额不足时不改任何业务数据', async () => {
      const own = await addBuilding(firstB, 4, 0);
      const pair = await addBuilding(firstB, 4, 1);
      const different = await addBuilding(firstB, 4, 2, 0, 'library');
      const max = await addBuilding(firstB, 5, 3);
      const maxPair = await addBuilding(firstB, 5, 4);
      const foreign = await addBuilding(firstA, 4, 0);
      const before = await campusData(firstB);
      assert.equal(codeOf(await merge(firstB, [own, foreign]).expect(409)), 'GAME_MERGE_INVALID');
      assert.equal(codeOf(await merge(firstB, [own, own]).expect(409)), 'GAME_MERGE_INVALID');
      assert.equal(codeOf(await merge(firstB, [own, different]).expect(409)), 'GAME_MERGE_INVALID');
      assert.equal(codeOf(await merge(firstB, [own, max]).expect(409)), 'GAME_MERGE_INVALID');
      assert.equal(codeOf(await merge(firstB, [max, maxPair]).expect(409)), 'GAME_MAX_LEVEL');
      assert.equal(codeOf(await merge(firstB, [own, pair]).expect(409)), 'GAME_COINS_INSUFFICIENT');
      assert.equal(codeOf(await demolish(firstB, foreign).expect(409)), 'GAME_BUILDING_INVALID');
      assert.deepEqual(await campusData(firstB), before);
      assert.equal(await count('game_requests', firstB), 0);
    });

    await check('隐式归属字段、重复 JSON 字段、无效幂等键和拆除请求体均拒绝', async () => {
      const path = '/game/merges';
      const ids = [keeper, removed];
      await http.post(path).send({ buildingIds: ids }).expect(401);
      assert.equal(codeOf(await http.post(path).set('Authorization', tokens[firstA.id])
        .send({ buildingIds: ids }).expect(400)), 'INVALID_IDEMPOTENCY_KEY');
      assert.equal(codeOf(await merge(firstA, ids, [ledgerKey(), ledgerKey()]).expect(400)), 'INVALID_IDEMPOTENCY_KEY');
      assert.equal(codeOf(await merge(firstA, ids).send({ userId: firstB.id }).expect(400)), 'VALIDATION_ERROR');
      assert.equal(codeOf(await http.post(path).set('Authorization', tokens[firstA.id])
        .set('Idempotency-Key', ledgerKey()).type('json')
        .send(`{"buildingIds":[],"buildingIds":${JSON.stringify(ids)}}`).expect(400)), 'VALIDATION_ERROR');
      assert.equal(codeOf(await demolish(firstA, keeper).send({}).expect(400)), 'VALIDATION_ERROR');
      assert.equal(codeOf(await demolish(firstA, 'invalid-id').expect(400)), 'VALIDATION_ERROR');
    });

    await check('相同幂等键并发重放相同快照，过期只清回执且旧键永久拒绝重做', async () => {
      const start = clock.now;
      const target = await addBuilding(historian, 1, 0);
      await campus(historian).expect(200);
      const key = ledgerKey();
      const results = await Promise.all([demolish(historian, target, key), demolish(historian, target, key, otherHttp)]);
      assert.deepEqual(results.map(({ status }) => status), [200, 200]);
      assert.deepEqual(results[0].body.data, results[1].body.data);
      assert.equal(results[0].body.data.campus.coins, 205);
      const expiry = new Date(start.getTime() + 86400000);
      clock.now = expiry;
      try {
        assert.equal(codeOf(await demolish(historian, target, key).expect(409)), 'IDEMPOTENCY_RESULT_UNAVAILABLE');
        const { GameRequestCleanupService } = await code('game/game-request-cleanup.service.js');
        await app.get(GameRequestCleanupService).clearExpiredReceipts(expiry);
        const [receipt] = await prisma.gameRequest.findMany({ where: { userId: historian.id } });
        assert.equal(receipt.result, null);
        assert.equal(receipt.keyHash.length, 64);
        assert.equal(receipt.fingerprint.length, 64);
        assert.equal(receipt.receiptExpiresAt, null);
        assert.equal(codeOf(await demolish(historian, target, key).expect(409)), 'IDEMPOTENCY_RESULT_UNAVAILABLE');
        assert.equal(codeOf(await demolish(historian, keeper, key).expect(409)), 'IDEMPOTENCY_CONFLICT');
        assert.equal((await campusData(historian)).coins, 205);
      } finally {
        clock.now = start;
      }
    });

    await check('合成及拆除腾出空地后，当天未建账目可补建，已建来源和已用配额保留', async () => {
      clock.now = at('2026-11-20T16:30:00.000Z');
      const before = await campusData(full);
      const [a, b] = before.buildings;
      const merged = (await merge(full, [b.id, a.id]).expect(200)).body.data;
      assert.equal(merged.campus.buildings.length, 29);
      assert.equal(merged.campus.quota.used, 1);
      const refill1 = (await sync(full).expect(200)).body.data;
      assert.deepEqual(refill1.built.map(({ building }) => building.tile), [b.tile]);
      const demolished = (await demolish(full, a.id).expect(200)).body.data;
      assert.deepEqual(demolished.campus.quota, { used: 2, limit: 5 });
      const refill2 = (await sync(full).expect(200)).body.data;
      assert.deepEqual(refill2.built.map(({ building }) => building.tile), [a.tile]);
      assert.equal(refill2.campus.quota.used, 3);
      const realBuilding = (await campusData(racer)).buildings[0].id;
      await demolish(racer, realBuilding).expect(200);
      assert.equal(await count('game_build_sources', racer), 5);
      assert.deepEqual((await sync(racer).expect(200)).body.data.built, []);
    });

    const exchange = (user, points, key = ledgerKey(), client = http) => client.post('/game/exchanges')
      .set('Authorization', tokens[user.id]).set('Idempotency-Key', key).send({ points });
    clock.now = at('2026-11-20T09:00:00.000Z');
    const exchangeState = async (user) => {
      const [wallet, account, rewards, records, receipts] = await Promise.all([
        prisma.gameCampus.findUniqueOrThrow({ where: { userId: user.id } }),
        prisma.pointsAccount.findUnique({ where: { userId: user.id } }),
        prisma.pointEntry.findMany({ where: { userId: user.id }, orderBy: { sequence: 'asc' } }),
        prisma.gameExchange.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } }),
        count('game_requests', user),
      ]);
      return { coins: wallet.coins, balance: account?.balance ?? 0n, rewards, records, receipts };
    };

    await check('积分停用时兑换 503 且无写入，启用后两实例同键只扣币和发分一次', async () => {
      await campus(exchanger).expect(200);
      await campus(exchangePeer).expect(200);
      const untouched = await exchangeState(exchanger);
      const key = ledgerKey();
      assert.equal(codeOf(await exchange(exchanger, 1, key).expect(503)), 'GAME_EXCHANGE_UNAVAILABLE');
      assert.deepEqual(await exchangeState(exchanger), untouched);
      process.env.ENGAGEMENT_ENABLED = 'true';
      await instance.query(db, "UPDATE engagement_control SET started_at = '2026-11-01 00:00:00' WHERE id = 1");
      const runtimeUser = decodeURIComponent(new URL(runtime.DATABASE_URL).username);
      await instance.query(db, `REVOKE INSERT ON \`${db}\`.point_entries FROM ?@'%'`, [runtimeUser]);
      try {
        assert.equal((await campusData(exchanger)).exchange.available, false);
        assert.equal(codeOf(await exchange(exchanger, 1, key).expect(503)), 'GAME_EXCHANGE_UNAVAILABLE');
        assert.deepEqual(await exchangeState(exchanger), untouched);
      } finally {
        await instance.query(db, `GRANT INSERT ON \`${db}\`.point_entries TO ?@'%'`, [runtimeUser]);
      }

      const [first, replay] = await Promise.all([
        exchange(exchanger, 1, key).expect(200), exchange(exchanger, 1, key, otherHttp).expect(200),
      ]);
      assert.deepEqual(first.body, replay.body);
      assert.equal(first.body.data.campus.coins, 100);
      assert.equal(first.body.data.coinsSpent, 100);
      assert.equal(first.body.data.weekRemaining, 299);
      const result = await exchangeState(exchanger);
      assert.equal(result.coins, 100n);
      assert.equal(result.balance, 1n);
      assert.equal(result.receipts, 1);
      assert.equal(result.records.length, 1);
      assert.equal(result.rewards.length, 1);
      assert.equal(result.rewards[0].delta, 1n);
      assert.equal(result.rewards[0].reason, 'campus_exchange');
      assert.equal(result.rewards[0].rewardKey, `campus-exchange:${result.records[0].id}`);
      assert.equal(codeOf(await exchange(exchanger, 2, key).expect(409)), 'IDEMPOTENCY_CONFLICT');
      assert.equal(codeOf(await exchange(exchanger, 2).expect(409)), 'GAME_COINS_INSUFFICIENT');
      assert.deepEqual(await exchangeState(exchanger), result);
      assert.equal((await exchangeState(exchangePeer)).coins, 200n);
    });

    await check('发分或兑换记录写入失败都撤销整次兑换，原键可恢复', async () => {
      for (const table of ['point_entries', 'game_exchanges']) {
        const before = await exchangeState(exchangePeer);
        const key = ledgerKey();
        await instance.query(db, `CREATE TRIGGER inject_exchange_failure BEFORE INSERT ON ${table}
          FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'isolated exchange fixture'`);
        try {
          assert.equal(codeOf(await exchange(exchangePeer, 1, key).expect(503)), 'SERVICE_UNAVAILABLE');
          assert.deepEqual(await exchangeState(exchangePeer), before);
        } finally {
          await instance.query(db, 'DROP TRIGGER inject_exchange_failure');
        }
        await exchange(exchangePeer, 1, key).expect(200);
      }
      const after = await exchangeState(exchangePeer);
      assert.equal(after.coins, 0n);
      assert.equal(after.balance, 2n);
      assert.equal(after.records.length, 2);
      assert.equal(after.receipts, 2);
    });

    await check('周上限 300 计入当周已有兑换，两实例并发不超发，上海周一零点立即换周', async () => {
      clock.now = at('2026-11-29T15:59:59.999Z');
      await instance.query(db, 'UPDATE game_campuses SET coins = 60100 WHERE user_id = ?', [exchanger.id]);
      const before = await campusData(exchanger);
      assert.equal(before.coins, 60100);
      assert.deepEqual(before.exchange, { available: true, weekRemaining: 300 });
      assert.equal(codeOf(await exchange(exchanger, 301).expect(409)), 'GAME_EXCHANGE_LIMIT');
      assert.equal((await exchange(exchanger, 20).expect(200)).body.data.weekRemaining, 280);
      const key = ledgerKey();
      const results = await Promise.all([exchange(exchanger, 280, key), exchange(exchanger, 280, ledgerKey(), otherHttp)]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409],
        JSON.stringify(results.map(({ status, body }) => [status, body.error?.code])));
      assert.equal(codeOf(results.find(({ status }) => status === 409)), 'GAME_EXCHANGE_LIMIT');
      assert.equal((await campusData(exchanger)).exchange.weekRemaining, 0);
      clock.now = at('2026-11-29T16:00:00.000Z');
      assert.equal((await campusData(exchanger)).exchange.weekRemaining, 300);
      const next = await exchange(exchanger, 300).expect(200);
      assert.equal(next.body.data.weekRemaining, 0);
      const result = await exchangeState(exchanger);
      assert.equal(result.coins, 100n);
      assert.equal(result.balance, 601n);
      assert.equal(result.rewards.length, 4);
      assert.equal(result.receipts, 4);
      assert.deepEqual(result.records.map(({ weekStart }) => weekStart.toISOString().slice(0, 10)),
        ['2026-11-16', '2026-11-23', '2026-11-23', '2026-11-30']);
    });

    await check('兑换提交后确认丢失，另一实例用原键恢复；回执过期仍不会重复扣币', async () => {
      await campus(exchangeAck).expect(200);
      const key = ledgerKey();
      const original = prisma.$transaction;
      let committed;
      prisma.$transaction = async (...args) => {
        const result = await original.apply(prisma, args);
        if (!committed && result?.coinsSpent === 100) {
          committed = result;
          throw new Error('fixture: exchange commit acknowledgement lost');
        }
        return result;
      };
      try {
        assert.equal(codeOf(await exchange(exchangeAck, 1, key).expect(503)), 'SERVICE_UNAVAILABLE');
      } finally {
        prisma.$transaction = original;
      }
      assert.ok(committed);
      const replay = await exchange(exchangeAck, 1, key, otherHttp).expect(200);
      assert.deepEqual(replay.body.data, committed);
      const after = await exchangeState(exchangeAck);
      assert.equal(after.coins, 100n);
      assert.equal(after.balance, 1n);
      assert.equal(after.receipts, 1);
      assert.equal(after.rewards.length, 1);
      assert.equal(after.records.length, 1);
      clock.now = new Date(clock.now.getTime() + 86400000);
      assert.equal(codeOf(await exchange(exchangeAck, 1, key, otherHttp).expect(409)), 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      assert.deepEqual(await exchangeState(exchangeAck), after);
    });

    const history = (user, query = '') => http.get(`/game/seasons${query}`).set('Authorization', tokens[user.id]);
    await check('北京时间跨年并发结算最近有楼的旧月，刚好用完预算仍加成，保留一月新楼和岗位', async () => {
      clock.now = at('2026-11-20T02:00:00.000Z');
      await campus(seasonMixed).expect(200);
      await addBuilding(seasonMixed, 5, 0);
      clock.now = at('2026-12-18T02:00:00.000Z');
      const oldBuilding = await addBuilding(seasonMixed, 4, 1, 0, 'canteen');
      await addBuilding(seasonMixed, 4, 2, 0, 'library');
      await prisma.budget.create({ data: { userId: seasonMixed.id, period: 'month', startOn: at('2026-12-01T00:00:00Z'),
        amountMinor: 7800n, version: 1 } });
      await prisma.ledgerEntry.create({ data: {
        id: ledgerId(), userId: seasonMixed.id, direction: 'expense', amountMinor: 7800n,
        occurredOn: at('2026-12-18T00:00:00Z'), createdAt: clock.now, updatedAt: clock.now,
      } });
      const newYear = at('2026-12-31T16:00:00.000Z');
      clock.now = newYear;
      const currentBuilding = await addBuilding(seasonMixed, 1, 3, 0, 'store');
      await prisma.gameCampus.update({ where: { userId: seasonMixed.id }, data: { settledAt: newYear, vaultMilli: 7000n } });
      await prisma.gameCitizen.deleteMany({ where: { userId: seasonMixed.id, status: 'visitor' } });
      await prisma.gameCitizen.createMany({ data: [
        { id: ledgerId(), userId: seasonMixed.id, templateKey: 'lin-xiaoman', status: 'resident', buildingId: oldBuilding,
          visitDay: at('2026-12-18T00:00:00Z'), assignedAt: at('2026-12-18T02:00:00Z'), residentAt: at('2026-12-18T02:00:00Z') },
        { id: ledgerId(), userId: seasonMixed.id, templateKey: 'yan-qiao', status: 'resident', buildingId: currentBuilding,
          visitDay: at('2027-01-01T00:00:00Z'), assignedAt: newYear, residentAt: newYear },
      ] });
      process.env.ENGAGEMENT_ENABLED = 'false';
      const snapshots = (await Promise.all([
        campus(seasonMixed).expect(200), sync(seasonMixed, otherHttp).expect(200), campus(seasonMixed).expect(200),
      ])).map(({ body }) => body.data.campus ?? body.data);
      const reports = snapshots.flatMap(item => item.settledSeason ? [item.settledSeason] : []);
      assert.equal(reports.length, 1);
      const [report] = reports;
      assert.deepEqual({ ...report, settledAt: undefined }, {
        season: '2026-12', buildings: [{ family: 'canteen', level: 4, tile: { x: 1, y: 0 } },
          { family: 'library', level: 4, tile: { x: 2, y: 0 } }], levelCounts: [0, 0, 0, 2, 0],
        buildingCount: 2, highestLevel: 4, score: 40, buildingCoins: 768, vaultCoins: 7,
        budgetMet: true, pointsReward: 10, pointsPending: true, settledAt: undefined,
      });
      for (const snapshot of snapshots) {
        assert.equal(snapshot.season, '2027-01');
        assert.equal(snapshot.coins, 975);
        assert.equal(snapshot.seasonScore, 1);
        assert.deepEqual(snapshot.buildings.map(item => item.id), [currentBuilding]);
        assert.equal(snapshot.citizens.find(item => item.templateKey === 'lin-xiaoman').buildingId, null);
        assert.equal(snapshot.citizens.find(item => item.templateKey === 'yan-qiao').buildingId, currentBuilding);
      }
      assert.deepEqual((await history(seasonMixed).expect(200)).body.data, { items: [report], nextCursor: null });
      assert.deepEqual((await history(seasonEmpty).expect(200)).body.data, { items: [], nextCursor: null });
      assert.equal(await count('point_entries', seasonMixed), 0);
    });

    await check('恢复积分后并发补发一次，仅新版流水展示赛季奖励，历史仅本人可查且游标稳定', async () => {
      process.env.ENGAGEMENT_ENABLED = 'true';
      await instance.query(db, "UPDATE engagement_control SET started_at = '2026-11-01 00:00:00' WHERE id = 1");
      await Promise.all([campus(seasonMixed).expect(200), campus(seasonMixed, otherHttp).expect(200)]);
      const original = (await history(seasonMixed).expect(200)).body.data.items[0];
      assert.equal(original.pointsPending, false);
      const rewards = await prisma.pointEntry.findMany({ where: { userId: seasonMixed.id } });
      assert.equal(rewards.length, 1);
      assert.equal(rewards[0].rewardKey, 'campus-season:2026-12');
      assert.equal(rewards[0].delta, 10n);
      const points = () => http.get('/engagement/points/entries').set('Authorization', tokens[seasonMixed.id]);
      const legacy = (await points().expect(200)).body.data;
      assert.deepEqual(legacy.items, []);
      assert.equal(legacy.snapshot.balance, '10');
      const current = (await points().set('X-Points-Entry-Reasons', 'campus_season').expect(200)).body.data;
      assert.equal(current.items[0].reason, 'campus_season');
      assert.equal(current.items[0].delta, '10');
      await http.get('/game/seasons').expect(401);
      for (const query of ['?cursor=2026-13', '?cursor=', '?userId=other', '?cursor=2026-03&cursor=2026-04']) {
        await history(seasonMixed, query).expect(400);
      }
      const stored = await prisma.gameSeason.findUniqueOrThrow({ where: { userId_season: { userId: seasonMixed.id, season: '2026-12' } } });
      await prisma.gameSeason.createMany({ data: ['01', '02', '03', '04', '05', '06'].map(month => ({
        ...stored, season: `2026-${month}`,
      })) });
      const page = await history(seasonMixed).expect(200);
      assert.equal(page.headers['cache-control'], 'no-store');
      assert.deepEqual(page.body.data.items.map(item => item.season), ['2026-12', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02']);
      assert.equal(page.body.data.nextCursor, '2026-02');
      assert.deepEqual((await history(seasonMixed, '?cursor=2026-02').expect(200)).body.data.items.map(item => item.season), ['2026-01']);
    });

    await check('跨月写入失败整体回滚，重试按旧月天气结完金库，空月无历史', async () => {
      const end = at('2027-01-31T16:00:00.000Z');
      clock.now = at('2027-01-31T15:00:00.000Z');
      await campus(seasonFailure).expect(200);
      await campus(seasonEmpty).expect(200);
      await addBuilding(seasonFailure, 5, 0);
      await prisma.budget.create({ data: { userId: seasonFailure.id, period: 'month', startOn: at('2027-01-01T00:00:00Z'),
        amountMinor: 100n, version: 1 } });
      await prisma.ledgerEntry.create({ data: {
        id: ledgerId(), userId: seasonFailure.id, direction: 'expense', amountMinor: 101n,
        occurredOn: at('2027-01-31T00:00:00Z'), createdAt: clock.now, updatedAt: clock.now,
      } });
      clock.now = end;
      await instance.query(db, `CREATE TRIGGER inject_season_points_failure BEFORE INSERT ON point_entries
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'isolated season fixture'`);
      const key = ledgerKey();
      try {
        await collect(seasonFailure, key).expect(503);
        assert.equal(await count('game_buildings', seasonFailure), 1);
        assert.equal(await count('game_seasons', seasonFailure), 0);
        assert.equal((await prisma.gameCampus.findUniqueOrThrow({ where: { userId: seasonFailure.id } })).coins, 200n);
      } finally {
        await instance.query(db, 'DROP TRIGGER inject_season_points_failure');
      }
      clock.now = at('2027-03-31T16:00:00.000Z');
      const claimed = (await collect(seasonFailure, key).expect(200)).body.data;
      assert.equal(claimed.collected, 0);
      assert.equal(claimed.campus.season, '2027-04');
      assert.equal(claimed.campus.settledSeason.season, '2027-01');
      assert.equal(claimed.campus.coins, 1009);
      assert.equal(claimed.campus.settledSeason.vaultCoins, 9);
      assert.equal(claimed.campus.settledSeason.budgetMet, false);
      assert.equal(claimed.campus.settledSeason.pointsPending, false);
      assert.deepEqual((await collect(seasonFailure, key, otherHttp).expect(200)).body.data, claimed);
      assert.equal((await campusData(seasonFailure)).settledSeason, null);
      assert.equal((await campusData(seasonEmpty)).settledSeason, null);
      assert.deepEqual((await history(seasonEmpty).expect(200)).body.data.items, []);
    });
  } finally {
    for (const app of apps) await app.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
