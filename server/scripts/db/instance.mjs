import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import net from 'node:net';
import mariadb from 'mariadb';
import { command, sanitize } from './command.mjs';

export const MYSQL_VERSION = '8.4.11';
const image = JSON.parse(await readFile(new URL('./mysql-image.json', import.meta.url), 'utf8')).image;
const token = () => randomBytes(16).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((r, reject) => server.listen(0, '127.0.0.1', r).on('error', reject));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return port;
}

/** IPv6 主机在连接串里必须加方括号。 */
const formatHost = (host) => (host.includes(':') ? `[${host}]` : host);

/**
 * 外部实例（CI 里由 GitHub Actions 服务容器提供）只提供「一台可连的 MySQL」，
 * 生命周期和端口都归 Runner 管，这里只接管自己创建的临时库。
 *
 * 拒绝带库名或参数的 URL：避免误连既有业务库，也避免把连接安全设置藏进 URL。
 */
function parseExternalUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('MIGRATION_MYSQL_URL 不是合法 URL'); }
  if (url.protocol !== 'mysql:') throw new Error('MIGRATION_MYSQL_URL 必须是 mysql:// 连接串');
  if (url.pathname !== '' && url.pathname !== '/') throw new Error('MIGRATION_MYSQL_URL 不得携带库名；测试只使用自建临时库');
  if (url.search !== '' || url.hash !== '') throw new Error('MIGRATION_MYSQL_URL 不得携带查询参数');
  // URL.hostname 对 IPv6 会自带方括号（"[::1]"）。连接参数要用裸地址，
  // 拼连接串时再由 formatHost 补回，否则会拼成 "[[::1]]"。
  const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1) : url.hostname;
  const port = Number(url.port === '' ? 3306 : url.port);
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (!hostname || !username || !password) throw new Error('MIGRATION_MYSQL_URL 必须包含主机、账号与密码');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MIGRATION_MYSQL_URL 端口无效');
  return { hostname, port, username, password };
}

export async function startInstance({ controlSocketTimeoutMs = 30000 } = {}) {
  const owner = token();
  // 三种来源互斥，优先级从「不碰本机 Docker」开始：外部实例 > 原生 mysqld > 本机 docker。
  const externalUrl = process.env.MIGRATION_MYSQL_URL;
  const external = externalUrl === undefined || externalUrl === '' ? null : parseExternalUrl(externalUrl);
  const adminPassword = external === null ? token() : external.password;
  const dbHost = external === null ? '127.0.0.1' : external.hostname;
  const adminUser = external === null ? 'root' : external.username;
  let port, child, scratch, container;
  let startupOutput = '';
  let initialized = false;
  let instanceUuid;
  let connection;
  const databases = new Set();
  // 本次创建的账号。外部实例不会随任务消失，必须自己回收，否则重复借用会累积账号。
  const createdUsers = new Set();
  const user = `m_${owner.slice(0, 12)}`;
  const password = `probe!@'${token()}`;
  const driver = async (pwd = adminPassword) => {
    const db = await mariadb.createConnection({ host: dbHost, port,
      user: adminUser, password: pwd, connectTimeout: 1000, socketTimeout: controlSocketTimeoutMs, allowPublicKeyRetrieval: true });
    db.on('error', () => {}); // Queries still reject; idle shutdown errors must not become uncaught exceptions.
    return db;
  };
  async function dispose() {
    // 外部实例在本任务结束后仍然存活，必须自己删掉建过的库与账号，否则会污染 Runner 的 service 容器。
    // 清理失败不能吞掉：仓库约定「任何清理失败，命令均失败」，否则残留资源会被下一个任务看到。
    let dropFailure = null;
    const fail = (message) => { if (dropFailure === null) dropFailure = new Error(message); };
    if (external !== null && connection) {
      // 先离开待删库：当前连接可能正停在被删的那个库上。
      await connection.query('USE `information_schema`').catch(() => {});
      for (const name of databases) {
        try { await connection.query(`DROP DATABASE IF EXISTS \`${name}\``); }
        catch { fail('外部实例上的临时库清理失败'); }
      }
      // 库之后删账号：库级授权随库消失，残留账号本身同样是污染。
      // 只回收登记的生成账号；测试后缀可含 @/引号，必须参数化删除。
      for (const name of createdUsers) {
        if (!/^[mr]_[a-f0-9]{12}[a-zA-Z0-9_@'-]{0,12}$/.test(name)) { fail('临时账号名异常，拒绝删除'); continue; }
        try { await connection.query("DROP USER IF EXISTS ?@'%'", [name]); }
        catch { fail('外部实例上的临时账号清理失败'); }
      }
    }
    await connection?.end().catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) {
      let control;
      try {
        if (initialized) {
          control = await driver();
          if ((await control.query('SELECT @@server_uuid AS uuid'))[0].uuid === instanceUuid) await control.query('SHUTDOWN');
        }
      }
      catch { /* If shutdown is unavailable, terminate only our child below. */ }
      finally { await control?.end().catch(() => {}); }
      await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
    }
    if (container) {
      const check = await command('docker', ['inspect', '--format', '{{index .Config.Labels "campus-ledger.owner"}}', container]);
      if (check.code !== 0 || check.output.trim() !== owner) throw new Error('资源归属不匹配，拒绝删除容器');
      const removal = await command('docker', ['rm', '-f', '-v', container]);
      if (removal.code !== 0) throw new Error('测试容器清理失败');
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await sleep(500); }
    }
    if (scratch) {
      // Delete only the exact mkdtemp directory created by this invocation, never user input.
      const actual = await realpath(scratch);
      if (actual !== resolve(scratch) || dirname(actual) !== await realpath(tmpdir()) || !actual.split(/[\\/]/).at(-1).startsWith('cl-migration-')) {
        throw new Error('临时目录归属不明，拒绝删除');
      }
      await rm(actual, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
    }
    if (dropFailure !== null) throw dropFailure;
  }
  try {
    if (external !== null) {
      // 与 README 和 Runbook 声明的顺序一致：外部实例 > 原生 mysqld > 本机 docker。
      // 外部实例由 Runner（GitHub Actions 服务容器）启动，这里只借用、不接管生命周期；
      // 不启动容器也就不需要 docker.sock。显式优先于 MIGRATION_MYSQLD，
      // 避免两个变量同时存在时把外部主机和原生端口混在一起。
      port = external.port;
    } else if (process.env.MIGRATION_MYSQLD) {
      const executable = resolve(process.env.MIGRATION_MYSQLD);
      const version = await command(executable, ['--no-defaults', '--version'], { timeout: 10000 });
      if (version.code !== 0 || !version.output.includes(`Ver ${MYSQL_VERSION}`)) throw new Error(`原生 MySQL 必须为 ${MYSQL_VERSION}`);
      scratch = await mkdtemp(join(tmpdir(), 'cl-migration-'));
      const data = join(scratch, 'data');
      const init = await command(executable, ['--no-defaults', '--initialize-insecure', `--datadir=${data}`, '--console'], { timeout: 120000 });
      if (init.code !== 0) throw new Error('独占 MySQL 数据目录初始化失败');
      port = await freePort();
      child = spawn(executable, ['--no-defaults', `--datadir=${data}`, `--port=${port}`, '--bind-address=127.0.0.1',
        '--mysqlx=0', '--skip-log-bin', '--character-set-server=utf8mb4', '--default-storage-engine=InnoDB', '--console'],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', (chunk) => { startupOutput = (startupOutput + chunk.toString()).slice(-2500); });
      child.on('error', () => {});
    } else {
      const result = await command('docker', ['run', '-d', '--label', `campus-ledger.owner=${owner}`, '-p', '127.0.0.1::3306',
        '-e', 'MYSQL_ROOT_PASSWORD', '-e', 'MYSQL_ROOT_HOST=%', image,
        '--character-set-server=utf8mb4', '--default-storage-engine=InnoDB'],
      { env: { ...process.env, MYSQL_ROOT_PASSWORD: adminPassword }, timeout: 180000, secrets: [adminPassword] });
      if (result.code !== 0) throw new Error('无法启动独占 MySQL 容器；检查 Docker 引擎与锁定镜像，不回退到既有数据库');
      container = result.output.trim().split(/\r?\n/).find((line) => /^[a-f0-9]{64}$/.test(line));
      if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('容器标识无效');
      const mapping = await command('docker', ['port', container, '3306/tcp']);
      port = Number(mapping.output.trim().split(':').at(-1));
      if (!Number.isInteger(port) || !port) throw new Error('容器端口无效');
    }
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (child && child.exitCode !== null) throw new Error('独占 MySQL 进程提前退出：' + startupOutput);
      try { connection = await driver(child ? '' : adminPassword); break; } catch { await sleep(250); }
    }
    if (!connection) throw new Error('独占 MySQL 未在启动预算内就绪');
    const meta = (await connection.query('SELECT @@version AS version, @@server_uuid AS uuid, @@character_set_server AS charset, @@default_storage_engine AS engine'))[0];
    if (meta.version !== MYSQL_VERSION || meta.charset !== 'utf8mb4' || meta.engine !== 'InnoDB') throw new Error('MySQL 版本或引擎/字符集不符');
    if (child) {
      const ini = await readFile(join(scratch, 'data/auto.cnf'), 'utf8');
      if (!ini.includes(meta.uuid)) throw new Error('连接的实例与本任务数据目录不一致');
      await connection.query(`ALTER USER 'root'@'localhost' IDENTIFIED BY ?`, [adminPassword]);
    }
    instanceUuid = meta.uuid;
    initialized = true;
    await connection.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [user, password]);
    createdUsers.add(user);
    async function assertOwner() {
      if (!initialized || (child && child.exitCode !== null)) throw new Error('实例不再属于本任务');
      if ((await connection.query('SELECT @@server_uuid AS uuid'))[0].uuid !== meta.uuid) throw new Error('实例身份改变，停止操作');
    }
    async function createDatabase(name = `t_${token()}`) {
      if (!/^t_[a-f0-9]{32}$/.test(name)) throw new Error('非法临时库名');
      await assertOwner();
      if (databases.has(name)) throw new Error('临时库已登记');
      await connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      databases.add(name);
      await connection.query(`GRANT ALL ON \`${name}\`.* TO ?@'%'`, [user]);
      return name;
    }
    const url = (db, suppliedPassword = password) => `mysql://${encodeURIComponent(user)}:${encodeURIComponent(suppliedPassword)}@${formatHost(dbHost)}:${port}/${db}`;
    return { version: meta.version, uuid: meta.uuid, port, user, password, createDatabase, url,
      async runtimeUrl(db, { databaseWide = false, usernameSuffix = '' } = {}) {
        await assertOwner();
        if (!databases.has(db)) throw new Error('非本任务库');
        if (typeof usernameSuffix !== 'string' || !/^[a-zA-Z0-9_@'-]{0,12}$/.test(usernameSuffix)) throw new Error('非法测试账号后缀');
        const runtimeUser = `r_${token().slice(0, 12)}${usernameSuffix}`, runtimePassword = token();
        await connection.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [runtimeUser, runtimePassword]);
        createdUsers.add(runtimeUser);
        if (databaseWide) {
          // 本地联调在迁移之前调用本方法：此刻库里没有表可逐表授权，而该库由本任务独占，
          // 因此按库授予同等 DML 权限，迁移新建的表自动覆盖。
          // 测试路径保持逐表授权，否则库级权限会让按表 REVOKE 的故障注入失效。
          await connection.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.* TO ?@'%'`, [runtimeUser]);
        } else {
          const tables = await connection.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [db]);
          for (const table of tables) {
            if (table.name.toLowerCase() === '_prisma_migrations') continue;
            const identifier = table.name.replaceAll('`', '``');
            const appendOnly = table.name === 'point_entries' || table.name === 'backup_export_audits';
            const privileges = appendOnly ? 'SELECT, INSERT' : 'SELECT, INSERT, UPDATE, DELETE';
            await connection.query(`GRANT ${privileges} ON \`${db}\`.\`${identifier}\` TO ?@'%'`, [runtimeUser]);
          }
        }
        return `mysql://${encodeURIComponent(runtimeUser)}:${runtimePassword}@${formatHost(dbHost)}:${port}/${db}`;
      },
      async query(db, sql, params = []) {
        await assertOwner();
        if (!databases.has(db)) throw new Error('拒绝访问非本任务临时库');
        await connection.query(`USE \`${db}\``);
        return connection.query(sql, params);
      },
      async rebuild(db) {
        await assertOwner();
        if (!databases.has(db)) throw new Error('拒绝重建非本任务拥有的库');
        await connection.query(`DROP DATABASE \`${db}\``);
        databases.delete(db);
        return createDatabase(db);
      }, dispose };
  } catch (error) { await dispose(); throw new Error(sanitize(error.message, [adminPassword, user, password]), { cause: error }); }
}
