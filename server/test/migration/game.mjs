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
      if (name !== migration) await cp(join(source, name), join(target, name), { recursive: true });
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
}

export async function gameChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const { GAME_CLOCK, databaseNow } = await code('game/game-runtime.js');
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  const deployed = await migrate({ root, env });
  assert.equal(deployed.code, 0, deployed.output);
  const runtime = {
    NODE_ENV: 'test', DATABASE_URL: await instance.runtimeUrl(db), GAME_ENABLED: 'true',
    DB_AUTH_RSA_PUBLIC_KEY: (await instance.query(db, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value,
  };
  const previous = Object.fromEntries(Object.keys(runtime).map((key) => [key, process.env[key]]));
  Object.assign(process.env, runtime);
  // 北京时间 2026-11-20 10:00；null 表示改用数据库真实时间。
  const clock = { now: new Date('2026-11-20T02:00:00.000Z') };
  const apps = [];
  try {
    const open = async () => {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) })
        .overrideProvider(GAME_CLOCK).useValue(async (tx) => clock.now ?? databaseNow(tx))
        .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true, installmentsEnabled: true })
        .compile();
      const app = module.createNestApplication();
      apps.push(app);
      app.useLogger(false);
      configureApp(app);
      await app.init();
      return app;
    };
    const app = await open();
    const peer = await open();
    const prisma = app.get(PrismaService);
    const password = 'test-only game fixture';
    const passwordHash = await app.get(PasswordHasher).hash(password);
    const users = ['game_owner', 'game_racer', 'game_full', 'game_installment']
      .map((account) => ({ id: ledgerId(), account, passwordHash }));
    await prisma.user.createMany({ data: users });
    const [owner, racer, full, installer] = users;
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

    await check('首次读取自动建档且并发只建一次，启用时刻固定', async () => {
      await http.get('/game/campus').expect(401);
      const results = await Promise.all([campus(owner), campus(owner, request(peer.getHttpServer())), campus(owner), campus(owner)]);
      for (const result of results) {
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.headers['cache-control'], 'no-store');
      }
      const snapshot = results[0].body.data;
      assert.deepEqual({ ...snapshot, serverNow: undefined }, {
        rulesVersion: 'campus-v1', businessDay: '2026-11-20', serverNow: undefined, season: '2026-11', seasonScore: 0,
        coins: 200, vault: { amount: 0, cap: 1000 }, land: { columns: 5, rows: 6 }, buildings: [], citizens: [],
        quota: { used: 0, limit: 5 }, weather: null, streakDays: 0, exchange: { available: false, weekRemaining: 0 },
        settledSeason: null,
      });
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
  } finally {
    for (const app of apps) await app.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
