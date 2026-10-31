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

export async function startInstance() {
  const owner = token();
  const adminPassword = token();
  let port, child, scratch, container;
  let startupOutput = '';
  let initialized = false;
  let instanceUuid;
  let connection;
  const databases = new Set();
  const user = `m_${owner.slice(0, 12)}`;
  const password = `probe!@'${token()}`;
  const driver = async (pwd = adminPassword) => {
    const db = await mariadb.createConnection({ host: '127.0.0.1', port,
      user: 'root', password: pwd, connectTimeout: 1000, socketTimeout: 30000, allowPublicKeyRetrieval: true });
    db.on('error', () => {}); // Queries still reject; idle shutdown errors must not become uncaught exceptions.
    return db;
  };
  async function dispose() {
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
  }
  try {
    if (process.env.MIGRATION_MYSQLD) {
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
    const url = (db, suppliedPassword = password) => `mysql://${encodeURIComponent(user)}:${encodeURIComponent(suppliedPassword)}@127.0.0.1:${port}/${db}`;
    return { version: meta.version, uuid: meta.uuid, port, user, password, createDatabase, url,
      async runtimeUrl(db) {
        await assertOwner();
        if (!databases.has(db)) throw new Error('非本任务库');
        const runtimeUser = `r_${token().slice(0, 12)}`, runtimePassword = token();
        await connection.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [runtimeUser, runtimePassword]);
        const tables = await connection.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [db]);
        for (const table of tables) {
          if (table.name.toLowerCase() === '_prisma_migrations') continue;
          const identifier = table.name.replaceAll('`', '``');
          await connection.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.\`${identifier}\` TO ?@'%'`, [runtimeUser]);
        }
        return `mysql://${runtimeUser}:${runtimePassword}@127.0.0.1:${port}/${db}`;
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
