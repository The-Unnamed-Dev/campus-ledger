import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { command, migrate } from '../../scripts/db/command.mjs';
import { categoryMutationChecks } from './category-mutations.mjs';
import { seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');
const input = (name = '餐饮') => ({ name, icon: 'food', direction: 'expense' });

export async function categoryMigrationChecks({ root, base, instance, check }) {
  const source = resolve(root, 'prisma/migrations');
  const names = (await readdir(source, { withFileTypes: true })).filter((row) => row.isDirectory()).map((row) => row.name).sort();
  const name = names.find((value) => value.endsWith('_category_foundation'));
  assert.ok(name);
  const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const userId = id();
  const seed = async (database) => instance.query(database,
    'INSERT INTO users (id, account, password_hash, created_at) VALUES (?, ?, ?, ?)',
    [userId, 'category_upgrade_fixture', 'artificial-old-password-hash', '2026-11-01 00:00:00.000']);
  for (const boundary of [0, ...statements.map((_, index) => index + 1)]) {
    await check(boundary === 0 ? '分类迁移升级保留既有账号，重复部署和未来复合引用约束' :
      `分类迁移第 ${boundary} 条 DDL 后中断：停止、识别状态和恢复重放`, async () => {
      const scratch = await mkdtemp(join(base, '.work-categories-'));
      try {
        await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
        await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
        await mkdir(join(scratch, 'migrations'));
        for (const previous of names.filter((value) => value < name)) {
          await cp(join(source, previous), join(scratch, 'migrations', previous), { recursive: true });
        }
        await cp(join(source, 'migration_lock.toml'), join(scratch, 'migrations/migration_lock.toml'));
        const database = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
        delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
        assert.equal((await run()).code, 0); await seed(database);
        const before = JSON.stringify(await instance.query(database, 'SELECT * FROM users'));
        const history = JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name'));
        await mkdir(join(scratch, 'migrations', name));
        const file = join(scratch, 'migrations', name, 'migration.sql');
        await writeFile(file, boundary === 0 ? sql : statements.slice(0, boundary).join(';\n') +
          ';\nINVALID_CATEGORY_MIGRATION;\n' + statements.slice(boundary).join(';\n') + ';\n', 'utf8');
        const upgraded = await run();
        if (boundary !== 0) {
          assert.notEqual(upgraded.code, 0);
          assert.equal((await instance.query(database, "SHOW TABLES LIKE 'categories'")).length, 1);
          assert.equal(JSON.stringify(await instance.query(database, 'SELECT * FROM users')), before);
          const failed = (await instance.query(database, 'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]))[0];
          assert.equal(failed.finished_at, null); assert.equal(failed.rolled_back_at, null);
          await assertFailedHistoryBlocksDeploy(instance, database, run);
          // 仅重建本任务拥有的无真实数据数据库；重新部署旧历史及同一人工账号夹具。
          await instance.rebuild(database);
          await rm(join(scratch, 'migrations', name), { recursive: true });
          // 重建库不释放命名锁：上一次失败部署的会话退出后再部署旧历史。
          await waitForMigrationLocks(instance, database);
          assert.equal((await run()).code, 0); await seed(database);
          await mkdir(join(scratch, 'migrations', name)); await writeFile(file, sql, 'utf8');
          assert.equal((await run()).code, 0);
        } else assert.equal(upgraded.code, 0, upgraded.output);
        assert.equal(JSON.stringify(await instance.query(database, 'SELECT * FROM users')), before);
        const earlier = await instance.query(database,
          'SELECT migration_name, checksum, finished_at FROM _prisma_migrations WHERE migration_name < ? ORDER BY migration_name', [name]);
        assert.ok(earlier.every((row) => row.finished_at));
        assert.deepEqual(earlier.map(({ migration_name, checksum }) => ({ migration_name, checksum })),
          JSON.parse(history).map(({ migration_name, checksum }) => ({ migration_name, checksum })));
        const completed = JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name'));
        await instance.query(database, 'INSERT INTO categories(id, user_id, name, icon, direction, updated_at) VALUES (?, ?, ?, ?, ?, NOW(3))',
          [id(), userId, '迁移后人工分类', 'other', 'expense']);
        const rows = JSON.stringify(await instance.query(database, 'SELECT * FROM categories'));
        assert.equal((await run()).code, 0);
        assert.equal(JSON.stringify(await instance.query(database, 'SELECT * FROM categories')), rows);
        assert.equal(JSON.stringify(await instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name')), completed);
        if (boundary === 0) {
          const categoryId = (await instance.query(database, 'SELECT id FROM categories'))[0].id;
          await instance.query(database, `CREATE TABLE category_reference_probe (
            id INT PRIMARY KEY, category_id CHAR(32) NOT NULL, user_id CHAR(32) NOT NULL,
            direction ENUM('income','expense') NOT NULL,
            FOREIGN KEY(category_id,user_id,direction) REFERENCES categories(id,user_id,direction)
            ON DELETE RESTRICT ON UPDATE RESTRICT
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
          await instance.query(database, 'INSERT INTO category_reference_probe VALUES (1, ?, ?, ?)', [categoryId, userId, 'expense']);
          await assert.rejects(instance.query(database, 'INSERT INTO category_reference_probe VALUES (2, ?, ?, ?)', [categoryId, userId, 'income']));
          await assert.rejects(instance.query(database, 'INSERT INTO category_reference_probe VALUES (3, ?, ?, ?)', [categoryId, id(), 'expense']));
          await assert.rejects(instance.query(database, 'DELETE FROM categories WHERE id=?', [categoryId]));
          await assert.rejects(instance.query(database, "UPDATE categories SET direction='income' WHERE id=?", [categoryId]));
        }
      } finally {
        assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-categories-'));
        await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  }
}

export async function categoryMutationMigrationChecks({ root, base, instance, check }) {
  await check('分类操作回执带数据升级、重复部署及 DDL 完成后中断恢复', async () => {
    const source = resolve(root, 'prisma/migrations');
    const names = (await readdir(source, { withFileTypes: true })).filter((row) => row.isDirectory()).map((row) => row.name).sort();
    const name = names.find((value) => value.endsWith('_category_mutations'));
    assert.ok(name);
    const scratch = await mkdtemp(join(base, '.work-category-mutations-'));
    try {
      await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
      await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
      const migrations = join(scratch, 'migrations');
      await mkdir(migrations);
      for (const previous of names.filter((value) => value < name)) {
        await cp(join(source, previous), join(migrations, previous), { recursive: true });
      }
      await cp(join(source, 'migration_lock.toml'), join(migrations, 'migration_lock.toml'));
      const database = await instance.createDatabase();
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
      delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
      const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
      assert.equal((await run()).code, 0);
      const { userId, categoryId, now } = await seedLedgerHistory(instance, database);
      await instance.query(database, `INSERT INTO ledger_entries (id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
        VALUES (?,?,1230,'expense',?,'2026-11-01',?,?)`, [id(), userId, categoryId, now, now]);
      const snapshot = () => snapshotLedgerHistory(instance, database);
      const entries = () => instance.query(database, 'SELECT * FROM ledger_entries');
      const history = () => instance.query(database, 'SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY migration_name');
      const before = await snapshot(), oldEntries = await entries(), oldHistory = await history();
      await cp(join(source, name), join(migrations, name), { recursive: true });
      const result = await run();
      assert.equal(result.code, 0, result.output);
      assert.equal(await snapshot(), before); assert.deepEqual(await entries(), oldEntries);
      const upgraded = await history();
      assert.deepEqual(upgraded.slice(0, -1), oldHistory);
      assert.equal(upgraded.at(-1).migration_name, name); assert.ok(upgraded.at(-1).finished_at);
      assert.equal((await instance.query(database, 'SELECT * FROM category_mutations')).length, 0);
      assert.equal((await run()).code, 0);
      assert.deepEqual(await history(), upgraded); assert.equal(await snapshot(), before); assert.deepEqual(await entries(), oldEntries);
      await assert.rejects(instance.query(database, 'DELETE FROM categories WHERE id=?', [categoryId]),
        (failure) => failure.errno === 1451);

      const interrupted = await instance.createDatabase();
      const interruptedEnv = { ...env, DATABASE_URL: instance.url(interrupted) };
      const interruptedRun = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env: interruptedEnv });
      const file = join(migrations, name, 'migration.sql');
      const sql = await readFile(file, 'utf8');
      await rm(file);
      await rmdir(join(migrations, name));
      assert.equal((await interruptedRun()).code, 0);
      await seedLedgerHistory(instance, interrupted);
      const preserved = await snapshotLedgerHistory(instance, interrupted);
      await cp(join(source, name), join(migrations, name), { recursive: true });
      await writeFile(file, sql + '\nINVALID_CATEGORY_MUTATION_DDL;\n');
      const failed = await interruptedRun();
      assert.notEqual(failed.code, 0);
      assert.match(failed.output, /Prisma=P3018\b/);
      const failedHistory = () => instance.query(interrupted,
        'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]);
      const unrecovered = await failedHistory();
      assert.deepEqual(unrecovered, [{ finished_at: null, rolled_back_at: null }]);
      await assertFailedHistoryBlocksDeploy(instance, interrupted, interruptedRun);
      assert.deepEqual(await failedHistory(), unrecovered);
      assert.deepEqual(await instance.query(interrupted, 'SHOW CREATE TABLE category_mutations'),
        await instance.query(database, 'SHOW CREATE TABLE category_mutations'));
      assert.equal(await snapshotLedgerHistory(instance, interrupted), preserved);
      assert.equal((await instance.query(interrupted, 'SELECT * FROM category_mutations')).length, 0);
      // DDL 已经生效且与评审后的定义一致，显式确认迁移后再部署。
      await writeFile(file, sql);
      const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
        'migrate', 'resolve', '--applied', name, '--config', join(scratch, 'prisma.config.ts')],
      { cwd: root, env: interruptedEnv, timeout: 30000, secrets: [instance.url(interrupted), instance.user, instance.password] });
      assert.equal(resolved.code, 0, '核对结构后确认已应用失败');
      assert.equal((await interruptedRun()).code, 0);
      assert.equal(await snapshotLedgerHistory(instance, interrupted), preserved);
    } finally {
      assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-category-mutations-'));
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

export async function categoryChecks({ root, instance, check }) {
  const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { SessionService } = await code('auth/session.service.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, deployed.output);
  const vars = ['NODE_ENV', 'PORT', 'DATABASE_URL', 'DB_AUTH_RSA_PUBLIC_KEY'];
  const previous = new Map(vars.map((name) => [name, process.env[name]]));
  process.env.NODE_ENV = 'test'; process.env.PORT = '3001'; process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const logs = [];
  const logger = { log() {}, warn(value) { logs.push(String(value)); }, error(value) { logs.push(String(value)); }, debug() {}, verbose() {} };
  let app, prisma, sessions, userA, userB, tokenA, tokenB;
  async function open() {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG).useValue(config).compile();
    app = module.createNestApplication(); app.useLogger(logger); configureApp(app); await app.init();
    prisma = app.get(PrismaService); sessions = app.get(SessionService);
  }
  const post = (token, body, requestKey = key()) => request(app.getHttpServer()).post('/categories')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).send(body);
  const get = (token, query = '') => request(app.getHttpServer()).get(`/categories${query}`).set('Authorization', `Bearer ${token}`);
  const login = async (account) => {
    const result = await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', key()).send({ account, password: 'category fixture password' });
    assert.equal(result.status, 200); return result.body.data.token;
  };
  const count = async () => ({ categories: await prisma.category.count(), receipts: await prisma.categoryCreation.count() });
  try {
    await open();
    await check('分类没有预置数据：真实登录后创建和查询严格隔离两个用户', async () => {
      const hash = await app.get(PasswordHasher).hash('category fixture password');
      userA = { id: id(), account: 'category_user_a', passwordHash: hash };
      userB = { id: id(), account: 'category_user_b', passwordHash: hash };
      await prisma.user.createMany({ data: [userA, userB] });
      tokenA = await login(userA.account); tokenB = await login(userB.account);
      const before = await get(tokenA); assert.deepEqual(before.body, { data: [] });
      const sharedKey = key();
      const a = await post(tokenA, input(), sharedKey), b = await post(tokenB, input(), sharedKey);
      assert.equal(a.status, 201); assert.equal(b.status, 201); assert.notEqual(a.body.data.id, b.body.data.id);
      assert.deepEqual(Object.keys(a.body.data).sort(), ['id', 'name', 'icon', 'direction', 'isPreset', 'createdAt', 'updatedAt'].sort());
      assert.equal(a.body.data.isPreset, false);
      assert.deepEqual((await get(tokenA)).body, { data: [a.body.data] });
      assert.deepEqual((await get(tokenB)).body, { data: [b.body.data] });
      assert.equal((await get(tokenB, `?userId=${userA.id}`)).status, 400);
      for (const field of ['userId', 'ownerId']) {
        const rejected = await request(app.getHttpServer()).post(`/categories?${field}=${userA.id}`)
          .set('Authorization', `Bearer ${tokenB}`).set('Idempotency-Key', key()).send(input('查询参数拒绝'));
        assert.equal(rejected.status, 400); assert.equal(rejected.body.error.code, 'VALIDATION_ERROR');
      }
      const duplicate = await post(tokenA, input()); assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error.code, 'CATEGORY_NAME_CONFLICT');
      assert.deepEqual(await count(), { categories: 2, receipts: 2 });
      console.log('DEMO 分类前后=' + JSON.stringify({ before: before.body, created: a.body,
        mine: (await get(tokenA)).body, otherUserHasOwnId: b.body.data.id, duplicate: duplicate.body }));
    });
    await check('MySQL 名称 NFC、大小写、重音、方向及四字节字符边界', async () => {
      const requestKey = key();
      const first = await post(tokenA, input('  Cafe\u0301  '), requestKey); assert.equal(first.status, 201);
      assert.equal(first.body.data.name, 'Café');
      assert.deepEqual((await post(tokenA, input('Café'), requestKey)).body, first.body);
      assert.equal((await post(tokenA, input('Cafe\u0301'))).status, 409);
      for (const name of ['Food', 'food', 'Cafe', '🍀'.repeat(32)]) assert.equal((await post(tokenA, input(name))).status, 201);
      assert.equal((await post(tokenA, input('🍀'.repeat(33)))).status, 400);
      assert.equal((await post(tokenA, { ...input(), direction: 'income' })).status, 201);
      const filtered = await get(tokenA, '?direction=income');
      assert.equal(filtered.status, 200); assert.equal(filtered.body.data.length, 1);
      assert.equal(filtered.body.data[0].direction, 'income');
      await assert.rejects(prisma.category.create({ data: { id: id(), userId: id(), ...input('不存在用户') } }));
      await assert.rejects(instance.query(database,
        "INSERT INTO categories(id,user_id,name,icon,direction,updated_at) VALUES (?,?,'非法图标','INVALID','expense',NOW(3))", [id(), userA.id]));
      await assert.rejects(instance.query(database,
        "INSERT INTO categories(id,user_id,name,icon,direction,updated_at) VALUES (?,?,'非法方向','food','INVALID',NOW(3))", [id(), userA.id]));
      await assert.rejects(prisma.$executeRawUnsafe('CREATE TABLE runtime_category_forbidden(id INT)'));
    });
    await check('MySQL 并发同键同载荷只创建一次，同名异键及同键异载荷安全冲突', async () => {
      const sharedKey = key(), initial = await count();
      const results = await Promise.all(Array.from({ length: 8 }, () => post(tokenA, input('并发重放'), sharedKey)));
      assert.ok(results.every((response) => response.status === 201));
      for (const response of results) assert.deepEqual(response.body, results[0].body);
      assert.deepEqual(await count(), { categories: initial.categories + 1, receipts: initial.receipts + 1 });
      const names = await Promise.all([post(tokenA, input('并发同名')), post(tokenA, input('并发同名'))]);
      assert.deepEqual(names.map((response) => response.status).sort(), [201, 409]);
      assert.equal(names.find((response) => response.status === 409).body.error.code, 'CATEGORY_NAME_CONFLICT');
      const conflictKey = key();
      const conflicts = await Promise.all([post(tokenA, input('并发内容一'), conflictKey), post(tokenA, input('并发内容二'), conflictKey)]);
      assert.deepEqual(conflicts.map((response) => response.status).sort(), [201, 409]);
      assert.equal(conflicts.find((response) => response.status === 409).body.error.code, 'IDEMPOTENCY_CONFLICT');
      const persisted = JSON.stringify(await prisma.categoryCreation.findMany());
      assert.ok(!persisted.includes(sharedKey)); assert.ok(!persisted.includes(conflictKey));
      console.log('DEMO 并发重试=' + JSON.stringify({ requests: 8, created: 1, response: results[0].body }));
    });
    await check('回执保存失败使分类与请求整体回滚，原键可安全重试', async () => {
      const initial = await count(), requestKey = key();
      await instance.query(database, "CREATE TRIGGER category_receipt_failure BEFORE UPDATE ON category_creations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private category failure'");
      try {
        const failed = await post(tokenA, input('回执失败'), requestKey);
        assert.equal(failed.status, 503); assert.deepEqual(failed.body, { error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } });
        assert.deepEqual(await count(), initial);
      } finally { await instance.query(database, 'DROP TRIGGER category_receipt_failure'); }
      assert.equal((await post(tokenA, input('回执失败'), requestKey)).status, 201);
    });
    await check('提交后响应丢失返回 503，原键确认得到已提交分类而不重复', async () => {
      const original = prisma.$transaction.bind(prisma), requestKey = key(), initial = await count();
      prisma.$transaction = async (...args) => {
        const result = await original(...args);
        if (result?.name === '提交结果未知') throw new Error('synthetic private lost commit acknowledgement');
        return result;
      };
      let failed;
      try { failed = await post(tokenA, input('提交结果未知'), requestKey); }
      finally { prisma.$transaction = original; }
      assert.equal(failed.status, 503);
      assert.deepEqual(await count(), { categories: initial.categories + 1, receipts: initial.receipts + 1 });
      const replay = await post(tokenA, input('提交结果未知'), requestKey); assert.equal(replay.status, 201);
      assert.deepEqual(await count(), { categories: initial.categories + 1, receipts: initial.receipts + 1 });
      const expected = await prisma.category.findFirstOrThrow({ where: { userId: userA.id, name: '提交结果未知' } });
      assert.equal(replay.body.data.id, expected.id);
      assert.ok(!logs.join('\n').includes('synthetic private'));
    });
    await categoryMutationChecks({ check, app, prisma, sessions, instance, database, post, get, tokenA, tokenB, userId: userA.id });
    await check('已通过 Guard 后撤销会话，事务复核拒绝新增', async () => {
      const original = sessions.authorizeWrite.bind(sessions), initial = await count();
      sessions.authorizeWrite = async (tx, identity) => {
        await sessions.logout(tokenA); return original(tx, identity);
      };
      try { assert.equal((await post(tokenA, input('撤销后的写入'))).status, 401); }
      finally { sessions.authorizeWrite = original; }
      assert.deepEqual(await count(), initial);
      tokenA = await login(userA.account);
      const expiredToken = await login(userB.account);
      await prisma.authSession.updateMany({ where: { userId: userB.id }, data: { expiresAt: new Date(0) } });
      assert.equal((await post(expiredToken, input('过期后的写入'))).status, 401);
      assert.equal((await get(expiredToken)).status, 401);
    });
    await check('独立服务进程重启后回执持久有效，后来编辑不改变首次重放结果', async () => {
      const requestKey = key(), first = await post(tokenA, input('持久回执'), requestKey); assert.equal(first.status, 201);
      await prisma.category.update({ where: { id: first.body.data.id }, data: { name: '人工模拟后续编辑' } });
      const persisted = await count();
      await app.close(); app = undefined;
      const child = fork(resolve(root, 'test/migration/category-child.mjs'), [], {
        cwd: root, env: { ...process.env, CATEGORY_TEST_KEY: config.keys.get('v1').toString('base64url') },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 20000,
      });
      try {
        const result = await new Promise((resolveResult, reject) => {
          let response;
          child.on('message', (message) => {
            if (message?.ready) {
              child.send({ token: tokenA, key: requestKey, input: input('持久回执') }, (error) => {
                if (error) reject(new Error('分类重启子进程通信失败'));
              });
            } else response = message;
          });
          child.once('error', () => reject(new Error('分类重启子进程启动失败')));
          child.once('exit', (code) => {
            if (code !== 0 || !response) reject(new Error('分类重启子进程失败或超时'));
            else resolveResult(response);
          });
        });
        assert.equal(result.pid, child.pid); assert.notEqual(result.pid, process.pid);
        assert.equal(result.replay.status, 201); assert.deepEqual(result.replay.body, first.body);
        assert.equal(result.conflict.status, 409); assert.equal(result.conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      await open();
      assert.deepEqual(await count(), persisted);
      assert.equal(await prisma.category.count({ where: { userId: userA.id, name: '持久回执' } }), 0);
      assert.equal(await prisma.category.count({ where: { userId: userA.id, name: '人工模拟后续编辑' } }), 1);
    });
  } finally {
    await app?.close();
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}
