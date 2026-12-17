import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, cp, mkdir, writeFile, rm, rmdir, readFile, readdir, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, join, dirname } from 'node:path';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import mariadb from 'mariadb';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate, command, sanitize, lockKey, modelCovered } from '../../scripts/db/command.mjs';
import { httpStages, integrationTimeoutMs, migrationStages, selectSuites } from './suites.mjs';

/**
 * 取「同一实例的另一个可达地址」，用于验证别名不能绕过影子库身份校验。
 *
 * 数据库不一定和测试进程共享回环：CI 里它是独立容器（别名 mysql），
 * 此时把主机写成 localhost 只会得到 ECONNREFUSED，测不到身份校验。
 * 回环互换、外部主机解析为 IPv4，两种写法都指向同一个实例。
 */
async function aliasHostFor(hostname) {
  if (hostname === '127.0.0.1') return 'localhost';
  if (hostname === 'localhost') return '127.0.0.1';
  try { return (await lookup(hostname, { family: 4 })).address; }
  catch { return hostname; }
}

function encodedPathAlias(raw) {
  const alias = new URL(raw);
  alias.pathname = `/%${alias.pathname.charCodeAt(1).toString(16)}${alias.pathname.slice(2)}`;
  return alias;
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = resolve(root, 'test/migration');
async function migrationChecks({ instance, check }, scratch) {
  await cp(join(base, 'fixtures'), scratch, { recursive: true });
  const db = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
  delete env.MIGRATION_DATABASE_URL;
  delete env.SHADOW_DATABASE_URL;
  const config = join(scratch, 'prisma.config.ts');
  const run = (extra = {}) => migrate({ root, config, env, ...extra });
  // MySQL 只有在感知连接关闭后才释放命名锁；紧跟上一次部署的那次会抢不到锁，先等它释放。
  const waitLocks = (database = db) => waitForMigrationLocks(instance, database);
  const snapshot = async () => JSON.stringify({
    data: await instance.query(db, 'SELECT * FROM migration_probe ORDER BY id'),
    history: await instance.query(db, 'SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name'),
    structure: await instance.query(db, 'SHOW CREATE TABLE migration_probe'),
  });
  await check('空库首次迁移与真实迁移历史', async () => {
    assert.equal((await run()).code, 0);
    const history = await instance.query(db, 'SELECT migration_name, finished_at FROM _prisma_migrations');
    assert.equal(history.length, 1); assert.ok(history[0].finished_at);
    await instance.query(db, 'INSERT INTO migration_probe VALUES (?, ?)', [1, '人工夹具中文数据']);
  });
  await check('重复 deploy 保持结构、数据和历史不变', async () => {
    const before = await snapshot();
    assert.equal((await run()).code, 0);
    assert.equal(await snapshot(), before);
  });
  await check('成功历史对应文件被修改或缺失时阻止继续部署', async () => {
    const file = join(scratch, 'migrations/001_initial/migration.sql');
    const original = await readFile(file);
    try {
      await writeFile(file, Buffer.concat([original, Buffer.from('\n-- modified after application\n')]));
      await waitLocks();
      const modified = await run(); assert.notEqual(modified.code, 0); assert.ok(modified.output.includes('checksum'));
      await rm(file);
      await waitLocks();
      const missing = await run(); assert.notEqual(missing.code, 0); assert.ok(missing.output.includes('缺失'));
    } finally { await writeFile(file, original); }
    await waitLocks();
    const recovered = await run();
    assert.equal(recovered.code, 0, recovered.output);
  });
  await check('部分 DDL 已提交后失败且非零传播', async () => {
    await mkdir(join(scratch, 'migrations/002_partial'));
    await writeFile(join(scratch, 'migrations/002_partial/migration.sql'),
      'CREATE TABLE partial_probe (id INT PRIMARY KEY) ENGINE=InnoDB;\nTHIS IS INVALID SQL;\n');
    await waitLocks();
    assert.notEqual((await run()).code, 0);
    assert.equal((await instance.query(db, "SHOW TABLES LIKE 'partial_probe'")).length, 1);
    const failed = (await instance.query(db, "SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name='002_partial'"))[0];
    assert.equal(failed.finished_at, null); assert.equal(failed.rolled_back_at, null);
  });
  await check('失败历史阻止盲目重试且没有伪造回滚', async () => {
    await assertFailedHistoryBlocksDeploy(instance, db, run);
    assert.equal((await instance.query(db, 'SELECT COUNT(*) AS n FROM partial_probe'))[0].n, 0n);
  });
  await check('明确重建独占库，恢复已知版本及夹具，再部署成功', async () => {
    // Not an automatic failure handler: explicit disposable recovery exercise from the Runbook.
    await instance.rebuild(db);
    await rm(join(scratch, 'migrations/002_partial/migration.sql'));
    await rmdir(join(scratch, 'migrations/002_partial'));
    await waitLocks();
    const restored = await run();
    assert.equal(restored.code, 0, restored.output);
    await instance.query(db, 'INSERT INTO migration_probe VALUES (?, ?)', [1, '人工夹具中文数据']);
    assert.equal((await instance.query(db, 'SELECT value FROM migration_probe'))[0].value, '人工夹具中文数据');
    assert.equal((await instance.query(db, "SHOW TABLES LIKE 'partial_probe'")).length, 0);
    assert.equal((await instance.query(db, 'SELECT migration_name FROM _prisma_migrations')).length, 1);
    await waitLocks();
    const repeated = await run();
    assert.equal(repeated.code, 0, repeated.output);
  });
  await check('非本任务库不可重建或读取', async () => {
    await assert.rejects(instance.rebuild('existing_prod'));
    await assert.rejects(instance.query('existing_prod', 'SELECT 1'));
  });
  await check('运行时账号可读写但不可执行 DDL', async () => {
    const target = new URL(await instance.runtimeUrl(db));
    const runtime = await mariadb.createConnection({ host: target.hostname, port: Number(target.port),
      user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
      database: decodeURIComponent(target.pathname.slice(1)), connectTimeout: 2000, socketTimeout: 5000, allowPublicKeyRetrieval: true });
    runtime.on('error', () => {});
    try {
      assert.equal((await runtime.query('SELECT value FROM migration_probe'))[0].value, '人工夹具中文数据');
      await runtime.query('INSERT INTO migration_probe VALUES (?, ?)', [2, 'runtime']);
      await runtime.query('UPDATE migration_probe SET value=? WHERE id=2', ['updated']);
      await assert.rejects(runtime.query('CREATE TABLE forbidden_runtime(id INT)'));
      await runtime.query('DELETE FROM migration_probe WHERE id=2');
    } finally { await runtime.end(); }
  });
  await check('缺失 URL 和非法预算在连接前拒绝', async () => {
    await assert.rejects(run({ env: { ...env, DATABASE_URL: undefined } }));
    for (const value of ['0', '-1', 'Infinity', '']) await assert.rejects(run({ env: { ...env, MIGRATION_TIMEOUT_MS: value } }));
  });
  await check('真实错误凭据失败且输出不含账号、密码、URL', async () => {
    const badPassword = "bad@'secret";
    const badUrl = instance.url(db, badPassword);
    const result = await run({ env: { ...env, DATABASE_URL: badUrl } });
    assert.notEqual(result.code, 0);
    for (const value of [badUrl, instance.user, badPassword, encodeURIComponent(badPassword)]) assert.ok(!result.output.includes(value));
  });
  await check('不可达端口有界失败', async () => {
    const unavailable = new URL(env.DATABASE_URL); unavailable.port = '1';
    const start = Date.now();
    assert.notEqual((await run({ env: { ...env, DATABASE_URL: unavailable.toString(), MIGRATION_CONNECT_TIMEOUT_MS: '1000' }, timeout: 5000 })).code, 0);
    assert.ok(Date.now() - start < 11000);
  });
  await check('真实锁冲突失败且未增加迁移', async () => {
    assert.equal(Number((await instance.query(db, "SELECT GET_LOCK('prisma_migrate', 1) AS locked"))[0].locked), 1);
    try { assert.notEqual((await run({ timeout: 15000 })).code, 0); }
    finally { await instance.query(db, "SELECT RELEASE_LOCK('prisma_migrate')"); }
    assert.equal((await instance.query(db, 'SELECT migration_name FROM _prisma_migrations')).length, 1);
  });
  await check('已建立 TCP 连接但不响应，迁移总预算仍失败', async () => {
    const sockets = new Set();
    const blackhole = net.createServer((socket) => { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); });
    await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
    // 黑洞监听在本测试进程里，所以必须连本进程的回环。
    // 沿用 DATABASE_URL 的主机（外部实例下是 mysql）只会得到 ECONNREFUSED，
    // 那样测到的是「连不上」，而不是「已建连但不响应」的超时预算。
    const target = new URL(env.DATABASE_URL);
    target.hostname = '127.0.0.1';
    target.port = String(blackhole.address().port);
    try {
      for (const [connectMs, expectedCode] of [['5000', 124], ['500', 1]]) {
        const start = Date.now();
        const result = await run({ env: { ...env, DATABASE_URL: target.toString(), MIGRATION_CONNECT_TIMEOUT_MS: connectMs }, timeout: 1500 });
        assert.equal(result.code, expectedCode, result.output);
        assert.equal(result.timedOut, expectedCode === 124);
        assert.ok(Date.now() - start < 7500);
      }
    } finally { for (const socket of sockets) socket.destroy(); await new Promise((r) => blackhole.close(r)); }
  });
  await check('首迁移拒绝非受管非空库，既有数据不被删除或自动 baseline', async () => {
    const unmanaged = await instance.createDatabase();
    await instance.query(unmanaged, 'CREATE TABLE unmanaged_probe(id INT PRIMARY KEY, value VARCHAR(100)) ENGINE=InnoDB');
    await instance.query(unmanaged, 'INSERT INTO unmanaged_probe VALUES (1, ?)', ['不可自动覆盖的人工数据']);
    const result = await migrate({ root, env: { ...env, DATABASE_URL: instance.url(unmanaged) } });
    assert.notEqual(result.code, 0); assert.ok(result.output.includes('P3005'));
    assert.equal((await instance.query(unmanaged, 'SELECT value FROM unmanaged_probe'))[0].value, '不可自动覆盖的人工数据');
    assert.equal((await instance.query(unmanaged, "SHOW TABLES LIKE 'users'")).length, 0);
  });
  await check('当前完整迁移链与模型一致，带数据重复 deploy 保留历史', async () => {
    const empty = await instance.createDatabase();
    const shadow = await instance.createDatabase();
    const businessEnv = { ...env, DATABASE_URL: instance.url(empty), SHADOW_DATABASE_URL: instance.url(shadow) };
    const result = await migrate({ root, env: businessEnv });
    assert.equal(result.code, 0, result.output);
    await instance.query(empty, 'CREATE TABLE existing_probe(id INT PRIMARY KEY, value VARCHAR(100)) ENGINE=InnoDB');
    await instance.query(empty, 'INSERT INTO existing_probe VALUES (1, ?)', ['已有人工中文数据']);
    const tables = await instance.query(empty, 'SHOW TABLES');
    const schema = await readFile(resolve(root, 'prisma/schema.prisma'), 'utf8');
    const expected = [...schema.matchAll(/@@map\("([a-z_]+)"\)/g)].map((match) => match[1]);
    assert.ok(expected.length > 0); assert.match(schema, /model User\s*\{/);
    for (const table of expected) assert.ok(tables.some((row) => Object.values(row)[0] === table));
    const diff = await modelCovered({ root, env: businessEnv });
    assert.equal(diff.code, 0, diff.output);
    const history = () => instance.query(empty,
      'SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name');
    const migrations = (await readdir(resolve(root, 'prisma/migrations'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    const before = await history();
    assert.deepEqual(before.map((row) => row.migration_name), migrations);
    assert.ok(before.every((row) => row.finished_at !== null && row.rolled_back_at === null));
    await waitLocks(empty);
    const again = await migrate({ root, env: businessEnv });
    assert.equal(again.code, 0, again.output);
    assert.deepEqual(await history(), before);
    assert.equal((await instance.query(empty, 'SELECT value FROM existing_probe WHERE id=1'))[0].value, '已有人工中文数据');
    for (const table of expected) {
      const metadata = await instance.query(empty, 'SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?', [empty, table]);
      assert.equal(metadata[0].collation, 'utf8mb4_bin');
    }
  });
  await check('#106 公告表带数据升级、DDL 重跑及失败历史阻断', async () => {
    const database = await instance.createDatabase();
    const failedDatabase = await instance.createDatabase();
    const source = resolve(root, 'prisma/migrations');
    const staged = join(scratch, 'issue106');
    const migration = '20261122120000_announcements';
    await mkdir(join(staged, 'migrations'), { recursive: true });
    await cp(join(base, 'fixtures/prisma.config.ts'), join(staged, 'prisma.config.ts'));
    await cp(resolve(root, 'prisma/schema.prisma'), join(staged, 'schema.prisma'));
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name < migration) await cp(join(source, entry.name), join(staged, 'migrations', entry.name), { recursive: true });
    }
    const deploy = (target) => migrate({ root, config: join(staged, 'prisma.config.ts'),
      env: { ...env, DATABASE_URL: instance.url(target) } });
    const userId = 'a'.repeat(32);
    for (const target of [database, failedDatabase]) {
      const result = await deploy(target);
      assert.equal(result.code, 0, result.output);
      await instance.query(target, 'INSERT INTO users (id, account, password_hash) VALUES (?, ?, ?)',
        [userId, 'existing106', 'fixture-hash']);
    }
    const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
    // A committed table without a failed Prisma record can safely replay the DDL.
    await instance.query(database, sql);
    const insert = 'INSERT INTO announcements (id, publisher_id, key_hash, fingerprint, title, body) VALUES (?, ?, ?, ?, ?, ?)';
    await instance.query(database, insert, ['b'.repeat(32), userId, 'c'.repeat(64), 'd'.repeat(64), '保留公告', '正文']);
    await cp(join(source, migration), join(staged, 'migrations', migration), { recursive: true });
    await waitLocks(database);
    const upgraded = await deploy(database);
    assert.equal(upgraded.code, 0, upgraded.output);
    assert.equal((await instance.query(database, 'SELECT title FROM announcements'))[0].title, '保留公告');
    assert.equal((await instance.query(database, 'SELECT account FROM users'))[0].account, 'existing106');

    const stagedSql = join(staged, 'migrations', migration, 'migration.sql');
    try {
      // The alternate SQL exists only in the isolated fixture and leaves a real failed Prisma row.
      await writeFile(stagedSql, sql + '\nTHIS IS INVALID SQL;\n');
      await waitLocks(failedDatabase);
      assert.notEqual((await deploy(failedDatabase)).code, 0);
    } finally {
      await cp(join(source, migration, 'migration.sql'), stagedSql);
    }
    const failureHistory = () => instance.query(failedDatabase,
      'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = ?', [migration]);
    const failed = await failureHistory();
    assert.equal(failed.length, 1);
    assert.equal(failed[0].finished_at, null);
    assert.equal(failed[0].rolled_back_at, null);
    assert.deepEqual(await instance.query(failedDatabase, 'SHOW CREATE TABLE announcements'),
      await instance.query(database, 'SHOW CREATE TABLE announcements'));
    await assertFailedHistoryBlocksDeploy(instance, failedDatabase, () => deploy(failedDatabase));
    assert.deepEqual(await failureHistory(), failed);
    assert.equal((await instance.query(failedDatabase, 'SELECT account FROM users'))[0].account, 'existing106');
  });

  await check('#105 审计迁移保留已有账号和公告，并可安全重跑', async () => {
    const database = await instance.createDatabase();
    const source = resolve(root, 'prisma/migrations');
    const staged = join(scratch, 'issue105');
    const migration = '20261123180000_admin_user_audit';
    await mkdir(join(staged, 'migrations'), { recursive: true });
    await cp(join(base, 'fixtures/prisma.config.ts'), join(staged, 'prisma.config.ts'));
    await cp(resolve(root, 'prisma/schema.prisma'), join(staged, 'schema.prisma'));
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name < migration) {
        await cp(join(source, entry.name), join(staged, 'migrations', entry.name), { recursive: true });
      }
    }
    const deploy = () => migrate({ root, config: join(staged, 'prisma.config.ts'),
      env: { ...env, DATABASE_URL: instance.url(database) } });
    const initial = await deploy();
    assert.equal(initial.code, 0, initial.output);
    const user = 'a'.repeat(32);
    await instance.query(database, 'INSERT INTO users (id, account, password_hash) VALUES (?, ?, ?)',
      [user, 'existing105', 'fixture-hash']);
    await instance.query(database, 'INSERT INTO announcements (id, publisher_id, key_hash, fingerprint, title, body) VALUES (?, ?, ?, ?, ?, ?)',
      ['b'.repeat(32), user, 'c'.repeat(64), 'd'.repeat(64), '已有公告', '正文']);
    const ddl = await readFile(join(source, migration, 'migration.sql'), 'utf8');
    await instance.query(database, ddl);
    await cp(join(source, migration), join(staged, 'migrations', migration), { recursive: true });
    await waitLocks(database);
    const upgrade = await deploy();
    assert.equal(upgrade.code, 0, upgrade.output);
    assert.equal((await instance.query(database, 'SELECT account FROM users'))[0].account, 'existing105');
    assert.equal((await instance.query(database, 'SELECT title FROM announcements'))[0].title, '已有公告');
  });

  await check('#105 管理员角色审计表带数据升级、DDL 重跑与既有行保全', async () => {
    const database = await instance.createDatabase();
    const source = resolve(root, 'prisma/migrations');
    const staged = join(scratch, 'issue105-role');
    const migration = '20261127120000_admin_role_audit';
    await mkdir(join(staged, 'migrations'), { recursive: true });
    await cp(join(base, 'fixtures/prisma.config.ts'), join(staged, 'prisma.config.ts'));
    await cp(resolve(root, 'prisma/schema.prisma'), join(staged, 'schema.prisma'));
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name < migration) {
        await cp(join(source, entry.name), join(staged, 'migrations', entry.name), { recursive: true });
      }
    }
    const deploy = () => migrate({ root, config: join(staged, 'prisma.config.ts'),
      env: { ...env, DATABASE_URL: instance.url(database) } });
    const initial = await deploy();
    assert.equal(initial.code, 0, initial.output);
    // 升级前就存在的账号、资料与既有审计行，迁移后必须原样保留。
    const user = 'a'.repeat(32);
    await instance.query(database, 'INSERT INTO users (id, account, password_hash, role) VALUES (?, ?, ?, ?)',
      [user, 'existing_role', 'fixture-hash', 'user']);
    await instance.query(database, 'INSERT INTO user_profiles (user_id, nickname, version) VALUES (?, ?, ?)',
      [user, '既有昵称', 4]);
    await instance.query(database,
      'INSERT INTO admin_user_audits (id, actor_id, target_id, key_hash, fingerprint, operation, version) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['b'.repeat(32), user, user, 'c'.repeat(64), 'd'.repeat(64), 'status', 1]);
    const ddl = await readFile(join(source, migration, 'migration.sql'), 'utf8');
    await instance.query(database, ddl);
    // 重跑同一份 DDL：脚本必须幂等。
    await instance.query(database, ddl);
    await cp(join(source, migration), join(staged, 'migrations', migration), { recursive: true });
    await waitLocks(database);
    const upgrade = await deploy();
    assert.equal(upgrade.code, 0, upgrade.output);
    assert.equal((await instance.query(database, 'SELECT account FROM users'))[0].account, 'existing_role');
    assert.equal((await instance.query(database, 'SELECT nickname, version FROM user_profiles'))[0].nickname, '既有昵称');
    assert.equal((await instance.query(database, 'SELECT operation FROM admin_user_audits'))[0].operation, 'status');
    // 新表可写、可按目标检索，且没有删除路径被迁移引入。
    await instance.query(database,
      'INSERT INTO admin_role_audits (id, operator, target_id, target_account, operation, previous_role, role, security_version, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['e'.repeat(32), 'script:test@host', user, 'existing_role', 'grant', 'user', 'admin', 0, '升级验证']);
    assert.equal((await instance.query(database,
      'SELECT role FROM admin_role_audits WHERE target_id = ?', [user]))[0].role, 'admin');
  });

  await check('慢迁移期间独占锁持续持有，第二个执行者失败', async () => {
    const concurrent = join(scratch, 'concurrent');
    await cp(join(base, 'fixtures'), concurrent, { recursive: true });
    await mkdir(join(concurrent, 'migrations/002_slow'));
    await writeFile(join(concurrent, 'migrations/002_slow/migration.sql'), 'DO SLEEP(9);\nCREATE TABLE guard_probe(id INT PRIMARY KEY) ENGINE=InnoDB;');
    const targetDb = await instance.createDatabase();
    const targetEnv = { ...env, DATABASE_URL: instance.url(targetDb) };
    const configPath = join(concurrent, 'prisma.config.ts');
    const first = migrate({ root, config: configPath, env: targetEnv });
    const key = lockKey(new URL(targetEnv.DATABASE_URL));
    const until = Date.now() + 10000;
    while ((await instance.query(targetDb, 'SELECT IS_USED_LOCK(?) AS owner', [key]))[0].owner === null && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 6100));
    assert.notEqual((await instance.query(targetDb, 'SELECT IS_USED_LOCK(?) AS owner', [key]))[0].owner, null);
    assert.notEqual((await migrate({ root, config: configPath, env: targetEnv })).code, 0);
    assert.equal((await first).code, 0);
  });
  await check('影子库使用同实例别名指回目标时，真实身份核验拒绝', async () => {
    let alias = new URL(env.DATABASE_URL);
    alias.hostname = await aliasHostFor(alias.hostname);
    // 数字 IP 解析后可能没有另一种主机写法。改用同库的编码路径，
    // 仍要经过真实身份核验，不能被 URL 字面相等的前置校验提前截断。
    if (alias.hostname === new URL(env.DATABASE_URL).hostname) alias = encodedPathAlias(env.DATABASE_URL);
    const result = await migrate({ root, config, env: { ...env, NODE_ENV: 'development', SHADOW_DATABASE_URL: alias.toString() }, mode: 'dev', createOnly: true, name: 'alias' });
    assert.notEqual(result.code, 0); assert.ok(result.output.includes('实际身份'));
  });
  await check('影子库使用编码路径指回目标时，真实身份核验拒绝', async () => {
    const alias = encodedPathAlias(env.DATABASE_URL);
    const result = await migrate({ root, config, env: { ...env, NODE_ENV: 'development', SHADOW_DATABASE_URL: alias.toString() }, mode: 'dev', createOnly: true, name: 'encoded_alias' });
    assert.notEqual(result.code, 0); assert.ok(result.output.includes('实际身份'));
  });
  await check('真实 dev --create-only 生成后不应用新迁移，再 dev 应用', async () => {
    const devDb = await instance.createDatabase(), shadow = await instance.createDatabase();
    const devEnv = { ...env, NODE_ENV: 'development', DATABASE_URL: instance.url(devDb), SHADOW_DATABASE_URL: instance.url(shadow) };
    assert.equal((await run({ env: devEnv })).code, 0);
    await writeFile(join(scratch, 'schema.prisma'), (await readFile(join(scratch, 'schema.prisma'), 'utf8')).replace('id Int @id', 'id Int @id\n  optional String?'));
    // Names are fixed to avoid any interactive name prompt in CI.
    const cli = resolve(root, 'node_modules/prisma/build/index.js');
    const result = await command(process.execPath, [cli, 'migrate', 'dev', '--create-only', '--name', 'add_optional', '--config', config],
      { cwd: root, env: devEnv, timeout: 30000, secrets: [devEnv.DATABASE_URL, devEnv.SHADOW_DATABASE_URL, instance.password, instance.user] });
    assert.equal(result.code, 0);
    assert.equal((await instance.query(devDb, "SHOW COLUMNS FROM migration_probe LIKE 'optional'")).length, 0);
    assert.equal((await migrate({ root, config, env: devEnv, mode: 'dev' })).code, 0);
    assert.equal((await instance.query(devDb, "SHOW COLUMNS FROM migration_probe LIKE 'optional'")).length, 1);
  });
  await check('真实 CLI 审阅指纹、模型核验与失败退出码', async () => {
    const cliRoot = join(scratch, 'cli');
    await mkdir(join(cliRoot, 'prisma'), { recursive: true });
    await cp(join(base, 'fixtures/migrations'), join(cliRoot, 'prisma/migrations'), { recursive: true });
    await cp(join(base, 'fixtures/schema.prisma'), join(cliRoot, 'prisma/schema.prisma'));
    await cp(join(root, 'scripts/db'), join(cliRoot, 'scripts/db'), { recursive: true });
    await mkdir(join(cliRoot, 'src/common/logging'), { recursive: true });
    await cp(join(root, 'src/common/logging/redact.ts'), join(cliRoot, 'src/common/logging/redact.ts'));
    await cp(join(root, 'package-lock.json'), join(cliRoot, 'package-lock.json'));
    await writeFile(join(cliRoot, 'package.json'), '{"type":"module"}');
    await cp(join(root, 'prisma.config.ts'), join(cliRoot, 'prisma.config.ts'));
    await symlink(resolve(root, 'node_modules'), join(cliRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const cliDb = await instance.createDatabase(), shadow = await instance.createDatabase();
    const localEnv = { ...process.env, NODE_ENV: 'development', MIGRATION_DATABASE_URL: instance.url(cliDb),
      SHADOW_DATABASE_URL: instance.url(shadow) };
    delete localEnv.DATABASE_URL;
    const cli = (...args) => command(process.execPath, ['--experimental-strip-types', join(cliRoot, 'scripts/db/migrate.mjs'), ...args],
      { cwd: cliRoot, env: localEnv, timeout: 75000, secrets: [localEnv.MIGRATION_DATABASE_URL, localEnv.SHADOW_DATABASE_URL, instance.user, instance.password] });
    assert.equal((await cli('dev', '--create-only', '--name', 'probe')).code, 2);
    assert.equal((await cli('review')).code, 0);
    const firstApply = await cli('dev');
    assert.equal(firstApply.code, 0, firstApply.output);
    const model = join(cliRoot, 'prisma/schema.prisma');
    await writeFile(model, (await readFile(model, 'utf8')).replace('id Int @id', 'id Int @id\n  second String?'));
    assert.equal((await cli('dev')).code, 2); // stale approval
    assert.equal((await cli('review')).code, 0);
    assert.equal((await cli('dev')).code, 2); // even a fresh stamp cannot approve missing SQL
    assert.equal((await cli('dev', '--create-only', '--name', 'second')).code, 0);
    assert.equal((await instance.query(cliDb, "SHOW COLUMNS FROM migration_probe LIKE 'second'")).length, 0);
    assert.equal((await cli('dev')).code, 2); // generated file changed the stamp
    assert.equal((await cli('review')).code, 0);
    assert.equal((await cli('dev')).code, 0);
    assert.equal((await instance.query(cliDb, "SHOW COLUMNS FROM migration_probe LIKE 'second'")).length, 1);
    localEnv.NODE_ENV = 'test';
    assert.equal((await cli('dev')).code, 2);
    localEnv.MIGRATION_DATABASE_URL = instance.url(cliDb, 'wrong-secret');
    assert.notEqual((await cli('deploy')).code, 0);
    localEnv.MIGRATION_DATABASE_URL = instance.url(cliDb);
    const privateValue = 'SYNTHETIC_PRIVATE_NAME_419582';
    await mkdir(join(cliRoot, 'prisma/migrations/003_private'));
    await writeFile(join(cliRoot, 'prisma/migrations/003_private/migration.sql'),
      `CREATE TABLE private_probe(value VARCHAR(100) UNIQUE) ENGINE=InnoDB;\nINSERT INTO private_probe VALUES ('${privateValue}');\nINSERT INTO private_probe VALUES ('${privateValue}');`);
    const failure = await cli('deploy');
    assert.notEqual(failure.code, 0);
    assert.ok(!failure.output.includes(privateValue));
    assert.ok(!failure.output.includes('Duplicate entry'));
    for (const safe of ['1062', 'P3018', '003_private', 'deploy']) assert.ok(failure.output.includes(safe), failure.output);
    const target = new URL(await instance.runtimeUrl(cliDb));
    const runtime = await mariadb.createConnection({ host: target.hostname, port: Number(target.port),
      user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
      database: decodeURIComponent(target.pathname.slice(1)), allowPublicKeyRetrieval: true, connectTimeout: 2000, socketTimeout: 5000 });
    runtime.on('error', () => {});
    try {
      const before = JSON.stringify(await instance.query(cliDb, 'SELECT * FROM _prisma_migrations ORDER BY id'));
      for (const sql of [
        "INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at) VALUES ('forged','fake','forged',CURRENT_TIMESTAMP(3))",
        "UPDATE _prisma_migrations SET finished_at=CURRENT_TIMESTAMP(3) WHERE migration_name='003_private'",
        "DELETE FROM _prisma_migrations WHERE migration_name='003_private'",
      ]) await assert.rejects(runtime.query(sql), (error) => error.errno === 1142);
      assert.equal(JSON.stringify(await instance.query(cliDb, 'SELECT * FROM _prisma_migrations ORDER BY id')), before);
      const retry = await assertFailedHistoryBlocksDeploy(instance, cliDb, () => cli('deploy'));
      assert.ok(!retry.output.includes(privateValue));
      console.log('PASS 真实 CLI 数据错误隐藏人工私密值；运行时 INSERT/UPDATE/DELETE 历史被拒绝，失败历史仍阻止部署');
    } finally { await runtime.end(); }
  });
}

async function compileService() {
  const options = { cwd: root, env: { ...process.env, NODE_ENV: 'test' }, timeout: 60000 };
  const generate = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'generate', '--config', 'prisma.config.ts'], options);
  assert.equal(generate.code, 0, 'Prisma 生成失败');
  const build = await command(process.execPath, [resolve(root, 'node_modules/@nestjs/cli/bin/nest.js'), 'build'], options);
  assert.equal(build.code, 0, `服务编译失败（退出码 ${build.code}）：${build.output.slice(-1500)}`);
}

async function removeScratch(scratch) {
  if (dirname(resolve(scratch)) !== base || !resolve(scratch).startsWith(join(base, '.work-'))) {
    throw new Error('拒绝删除未知目录');
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}

async function runIntegration(selected) {
  const timeoutMs = integrationTimeoutMs(process.env);
  process.env.MIGRATION_TIMEOUT_MS = String(timeoutMs);
  console.log(`[metric] migration_timeout_ms=${timeoutMs}`);
  let instance, scratch;
  let active = '初始化';
  let passed = 0;
  const migrations = migrationStages.filter(([group]) => selected.has(group));
  const http = httpStages.filter(([group]) => selected.has(group));

  async function check(name, fn) {
    active = name;
    const start = Date.now();
    try { await fn(); }
    catch (error) {
      console.error(`[metric] failed_check_elapsed_ms=${Date.now() - start}`);
      throw error;
    }
    passed += 1;
    console.log(`PASS ${name} (${Date.now() - start}ms)`);
  }

  async function openPhase() {
    const started = Date.now();
    // startInstance 只使用隔离测试实例，忽略应用的 DATABASE_URL。
    // 管理连接在有独立超时的 Prisma 子进程运行时可能空闲，仍须在其退出后核对状态及清理。
    instance = await startInstance({ controlSocketTimeoutMs: 180000 });
    console.log(`[metric] mysql_ready_ms=${Date.now() - started}`);
    console.log(`MySQL ${instance.version}, utf8mb4/InnoDB；使用隔离测试实例`);
    return { root, base, instance, check };
  }

  async function closePhase() {
    if (!instance) return;
    const closing = instance;
    instance = undefined;
    const started = Date.now();
    await closing.dispose();
    console.log(`[metric] mysql_cleanup_ms=${Date.now() - started}`);
  }

  async function runStages(stages, context) {
    for (const [, name, run] of stages) {
      active = name;
      await run(context);
    }
  }

  try {
    if (selected.has('migration') || migrations.length) {
      const context = await openPhase();
      if (selected.has('migration')) {
        scratch = await mkdtemp(join(base, '.work-'));
        await migrationChecks(context, scratch);
      }
      await runStages(migrations, context);
      if (http.length) {
        // CI 借用同一个 MySQL service。进入 HTTP 回归前回收 DDL 测试留下的临时库和授权。
        active = '清理迁移测试资源';
        await closePhase();
      }
    }
    if (http.length) {
      await check('独立数据库检查入口编译真实服务，不依赖其他 CI job 产物', compileService);
      active = '准备 HTTP 测试数据库';
      await runStages(http, await openPhase());
    }
    assert.ok(passed > 0, '未执行任何集成检查');
  } catch (error) {
    console.error(`FAIL ${active}；测试未通过（不输出原始驱动异常或凭据）`);
    console.error(sanitize(error.message, [instance?.password, instance?.user]));
    const frame = error.stack?.split('\n').find((line) => line.includes('integration.mjs:'));
    if (frame) console.error(frame.trim());
    throw new Error('数据库集成检查失败', { cause: error });
  } finally {
    try {
      await closePhase();
    } finally {
      if (scratch) await removeScratch(scratch);
    }
  }
  console.log(`RESULT ${passed}/${passed} 数据库集成检查通过`);
}

try {
  const selected = selectSuites(process.argv.slice(2));
  console.log(`数据库测试组：${[...selected].join(', ')}`);
  if ([...selected].some((group) => group !== 'lifecycle')) await runIntegration(selected);
  if (selected.has('lifecycle')) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', join(base, 'external-lifecycle.test.mjs')], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error('外部实例生命周期检查失败');
  }
} catch (error) {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
}
