// 外部 MySQL 实例资源生命周期的正式回归。
//
// 来源：!12 审查评论 #30171 的探针（6 项在隔离源码副本中全部通过），
// 以及「仅停用 createdUsers 删除循环时，既有套件仍 19/19 通过」这一保护缺口。
// 这里把它们固化为仓库测试，两种来源都要能跑：
//   - 本地默认：没有 MIGRATION_MYSQL_URL 时，自己起一台独占 Docker 实例（带归属标签）
//   - CI：有 MIGRATION_MYSQL_URL 时，直接借用 GitHub Actions 服务容器提供的一次性实例
//
// 关键断言都用**独立连接**核对（不复用被测实例的连接），否则「删干净了」
// 只能证明它自己的说法。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import mariadb from 'mariadb';
import { startInstance } from '../../scripts/db/instance.mjs';
import { command, sanitize } from '../../scripts/db/command.mjs';

const image = JSON.parse(readFileSync(new URL('../../scripts/db/mysql-image.json', import.meta.url))).image;
const ownerTag = `campus-ledger.test=${randomBytes(8).toString('hex')}`;
const rootPassword = randomBytes(24).toString('hex');

let borrowed = null; // { container }：本文件自己起的 Docker 实例，要在结束时销毁
let admin = null; // 独立管理连接
let adminEndpoint = null; // { hostname, port, username, password }
const saved = { url: process.env.MIGRATION_MYSQL_URL, native: process.env.MIGRATION_MYSQLD };

/** 解析外部 URL，只取连接所需的四元组，并确保不含库名/参数。 */
function parseEndpoint(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'mysql:') throw new Error('MIGRATION_MYSQL_URL 必须是 mysql://');
  if (url.pathname !== '' && url.pathname !== '/') throw new Error('MIGRATION_MYSQL_URL 不允许携带库名');
  if (url.search !== '' || url.hash !== '') throw new Error('MIGRATION_MYSQL_URL 不允许携带参数');
  return {
    hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
    port: Number(url.port === '' ? 3306 : url.port),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

const endpointUrl = (user, password) => `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${adminEndpoint.hostname}:${adminEndpoint.port}`;

/** 独立连接：不复用被测实例的连接，用于核对回收结果。 */
async function connect() {
  const db = await mariadb.createConnection({
    host: adminEndpoint.hostname, port: adminEndpoint.port,
    user: adminEndpoint.username, password: adminEndpoint.password,
    connectTimeout: 2000, socketTimeout: 15000, allowPublicKeyRetrieval: true,
  });
  db.on('error', () => {});
  return db;
}

async function waitUntilReady(deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const db = await connect();
      await db.end();
      return;
    } catch {
      if (Date.now() > deadline) throw new Error('等待 MySQL 就绪超时');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

before(async () => {
  if (process.env.MIGRATION_MYSQL_URL) {
    // CI：借用 Runner 提供的一次性实例，不接管它的生命周期。
    adminEndpoint = parseEndpoint(process.env.MIGRATION_MYSQL_URL);
  } else {
    // 本地：起一台独占实例，带唯一归属标签，结束时只删自己那台。
    const result = await command('docker', ['run', '-d', '--label', ownerTag, '-p', '127.0.0.1::3306',
      '-e', 'MYSQL_ROOT_PASSWORD', '-e', 'MYSQL_ROOT_HOST=%', image,
      '--character-set-server=utf8mb4', '--default-storage-engine=InnoDB'],
    { env: { ...process.env, MYSQL_ROOT_PASSWORD: rootPassword }, timeout: 180000, secrets: [rootPassword] });
    if (result.code !== 0) throw new Error('无法启动独占 MySQL 容器；本地执行需要 Docker 引擎');
    const container = result.output.trim().split(/\r?\n/).find((line) => /^[a-f0-9]{64}$/.test(line));
    if (!container) throw new Error('容器标识无效');
    borrowed = { container };
    const mapping = await command('docker', ['port', container, '3306/tcp']);
    const port = Number(mapping.output.trim().split(':').at(-1));
    if (!Number.isInteger(port) || port === 0) throw new Error('容器端口无效');
    adminEndpoint = { hostname: '127.0.0.1', port, username: 'root', password: rootPassword };
  }

  // 外部来源只接受 8.4.11，避免拿错版本做「通过」的假象。
  await waitUntilReady(60000);
  admin = await connect();
  const [{ version }] = await admin.query('SELECT @@version AS version');
  assert.equal(version, '8.4.11', `实例版本必须是 8.4.11，实际 ${version}`);
  process.env.MIGRATION_MYSQL_URL = endpointUrl(adminEndpoint.username, adminEndpoint.password);
  delete process.env.MIGRATION_MYSQLD;
});

after(async () => {
  await admin?.end().catch(() => {});
  if (borrowed) {
    // 只删自己创建的容器：先核对归属标签，避免误删别人的实例。
    const inspect = await command('docker', ['inspect', '--format', '{{index .Config.Labels "campus-ledger.test"}}', borrowed.container]);
    assert.equal(inspect.code, 0, '无法核对测试容器归属');
    assert.ok(inspect.output.includes(ownerTag.split('=')[1]), '容器归属标签不匹配，拒绝删除');
    const removal = await command('docker', ['rm', '-f', '-v', borrowed.container]);
    assert.equal(removal.code, 0, '外部实例回归所用容器清理失败');
  }
  if (saved.url === undefined) delete process.env.MIGRATION_MYSQL_URL;
  else process.env.MIGRATION_MYSQL_URL = saved.url;
  if (saved.native === undefined) delete process.env.MIGRATION_MYSQLD;
  else process.env.MIGRATION_MYSQLD = saved.native;
});

// 用例之间共享同一台实例，任何一条失败都不应把环境留在错误状态：
// 每个用例自己负责把它创建的库/账号删掉，并在 finally 里恢复 MIGRATION_MYSQL_URL。

test('非法外部 URL 在连接前被拒绝，且不回显提供的凭据', async () => {
  const secret = 'SYNTHETIC_EXTERNAL_SECRET';
  const base = endpointUrl(adminEndpoint.username, adminEndpoint.password);
  const invalid = [
    'not-a-url',
    `https://root:${secret}@127.0.0.1`,
    `${base}/existing-database`,
    `${base}?ssl=false`,
    `${base}#fragment`,
    `mysql://root:${secret}@127.0.0.1:0`,
    'mysql://root@127.0.0.1',
    'mysql://root:%ZZ@127.0.0.1',
  ];
  try {
    for (const value of invalid) {
      process.env.MIGRATION_MYSQL_URL = value;
      await assert.rejects(startInstance(), (error) => {
        assert.ok(!error.message.includes(secret), `错误信息不得包含凭据：${error.message}`);
        return true;
      });
    }
  } finally {
    process.env.MIGRATION_MYSQL_URL = base;
  }
});

test('外部实例优先于同时配置的原生 mysqld', async () => {
  // 原生程序指向一个真实存在但不是 mysqld 的可执行文件：若优先级写反，会在这里失败。
  process.env.MIGRATION_MYSQLD = process.execPath;
  let instance;
  try {
    instance = await startInstance();
    assert.equal(instance.version, '8.4.11');
    assert.equal(instance.port, adminEndpoint.port);
  } finally {
    delete process.env.MIGRATION_MYSQLD;
    await instance?.dispose();
  }
});

test('dispose 回收自建库、迁移账号与运行时账号，同前缀但不属于本任务的资源保持不变', async () => {
  const lookalikeDb = `t_${randomBytes(16).toString('hex')}`;
  const unrelatedUser = `probe_${randomBytes(6).toString('hex')}`;
  const probe = await connect();
  let instance;
  try {
    // 同前缀的库 + 无关账号：dispose 不许动它们。
    await probe.query(`CREATE DATABASE \`${lookalikeDb}\``);
    await probe.query(`CREATE TABLE \`${lookalikeDb}\`.marker(id INT)`);
    await probe.query("CREATE USER ?@'%' IDENTIFIED BY ?", [unrelatedUser, randomBytes(16).toString('hex')]);

    instance = await startInstance();
    // 已存在的同名库必须拒绝重建，避免删掉别人的数据。
    await assert.rejects(instance.createDatabase(lookalikeDb));
    const databases = [await instance.createDatabase(), await instance.createDatabase()];
    await instance.query(databases[0], 'CREATE TABLE t(id INT PRIMARY KEY)');
    const runtimeUsers = [
      new URL(await instance.runtimeUrl(databases[0])).username,
      new URL(await instance.runtimeUrl(databases[1])).username,
      decodeURIComponent(new URL(await instance.runtimeUrl(databases[0], { usernameSuffix: '@fixture' })).username),
      decodeURIComponent(new URL(await instance.runtimeUrl(databases[0], { usernameSuffix: "'fixture" })).username),
    ];
    assert.equal(new Set([instance.user, ...runtimeUsers]).size, 5);

    await instance.dispose();

    for (const name of databases) {
      const rows = await probe.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [name]);
      assert.equal(rows.length, 0, `库 ${name} 未回收`);
    }
    for (const name of [instance.user, ...runtimeUsers]) {
      const rows = await probe.query("SELECT User FROM mysql.user WHERE User = ? AND Host = '%'", [name]);
      assert.equal(rows.length, 0, `账号 ${name} 未回收`);
    }
    // 不属于本任务的资源必须原样保留。
    const marker = await probe.query(`SELECT COUNT(*) AS n FROM \`${lookalikeDb}\`.marker`);
    assert.equal(Number(marker[0].n), 0);
    const kept = await probe.query("SELECT User FROM mysql.user WHERE User = ? AND Host = '%'", [unrelatedUser]);
    assert.equal(kept.length, 1, '无关账号被误删');
  } finally {
    await instance?.dispose().catch(() => {});
    await probe.query(`DROP DATABASE IF EXISTS \`${lookalikeDb}\``);
    await probe.query("DROP USER IF EXISTS ?@'%'", [unrelatedUser]);
    await probe.end();
  }
});

test('建库成功但授权失败后，资源仍被登记并在 dispose 中回收', async () => {
  const account = `probe_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  const database = `t_${randomBytes(16).toString('hex')}`;
  const probe = await connect();
  let instance;
  try {
    // 只有 CREATE USER / CREATE（无 GRANT）：建库能成功，授权必然失败。
    await probe.query("CREATE USER ?@'%' IDENTIFIED BY ?", [account, password]);
    await probe.query(`GRANT CREATE USER, CREATE, DROP ON *.* TO '${account}'@'%'`);
    process.env.MIGRATION_MYSQL_URL = endpointUrl(account, password);

    instance = await startInstance();
    await assert.rejects(instance.createDatabase(database), /授权|GRANT|denied/i);
    const created = await probe.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database]);
    assert.equal(created.length, 1, '前置条件：库应已创建');

    await instance.dispose();

    const left = await probe.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database]);
    assert.equal(left.length, 0, '授权失败后库未被回收');
    const users = await probe.query("SELECT User FROM mysql.user WHERE User = ?", [instance.user]);
    assert.equal(users.length, 0, '授权失败后账号未被回收');
  } finally {
    process.env.MIGRATION_MYSQL_URL = endpointUrl(adminEndpoint.username, adminEndpoint.password);
    await probe.query(`DROP DATABASE IF EXISTS \`${database}\``);
    if (instance) await probe.query('DROP USER IF EXISTS ?@\'%\'', [instance.user]);
    await probe.query("DROP USER IF EXISTS ?@'%'", [account]);
    await probe.end();
  }
});

test('账号删除失败时 dispose 明确失败，且借用的实例保持存活', async () => {
  const account = `probe_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  const probe = await connect();
  let instance;
  try {
    await probe.query("CREATE USER ?@'%' IDENTIFIED BY ?", [account, password]);
    await probe.query(`GRANT CREATE USER ON *.* TO '${account}'@'%'`);
    process.env.MIGRATION_MYSQL_URL = endpointUrl(account, password);
    instance = await startInstance();

    // 只读模式下 DROP USER 会失败：清理必须报错，不能静默成功。
    await probe.query('SET GLOBAL read_only = ON');
    await assert.rejects(instance.dispose(), /临时账号清理失败/);
    // 借用实例不能因为清理失败而被关掉。
    const alive = await probe.query('SELECT @@version AS version');
    assert.equal(alive[0].version, '8.4.11');
  } finally {
    await probe.query('SET GLOBAL read_only = OFF');
    process.env.MIGRATION_MYSQL_URL = endpointUrl(adminEndpoint.username, adminEndpoint.password);
    if (instance) await probe.query('DROP USER IF EXISTS ?@\'%\'', [instance.user]);
    await probe.query("DROP USER IF EXISTS ?@'%'", [account]);
    await probe.end();
  }
});

test('控制连接中断时清理明确失败，而不是报告成功', async () => {
  const probe = await connect();
  let instance;
  let database;
  try {
    instance = await startInstance();
    database = await instance.createDatabase();
    await instance.query(database, 'SELECT 1');

    // 杀掉实例持有的控制连接，模拟网络中断/被杀会话。
    const sessions = await probe.query(
      'SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ? AND USER = ?', [database, adminEndpoint.username]);
    assert.equal(sessions.length, 1);
    await probe.query(`KILL ${Number(sessions[0].ID)}`);

    await assert.rejects(instance.dispose(), /临时库清理失败|临时账号清理失败/);
    const alive = await probe.query('SELECT @@version AS version');
    assert.equal(alive[0].version, '8.4.11');
  } finally {
    if (database) await probe.query(`DROP DATABASE IF EXISTS \`${database}\``);
    if (instance) await probe.query('DROP USER IF EXISTS ?@\'%\'', [instance.user]);
    await probe.end();
  }
});

// 凭据不进入断言信息或错误输出。
process.on('unhandledRejection', (error) => {
  throw new Error(sanitize(String(error?.message ?? error), [adminEndpoint?.password, rootPassword].filter(Boolean)));
});
