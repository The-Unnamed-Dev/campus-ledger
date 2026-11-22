import { spawn } from 'node:child_process';
import { resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { redactSensitive } from '../../src/common/logging/redact.ts';
import mariadb from 'mariadb';

export const lockKey = (url) => `cl_migrate_${createHash('sha256').update(decodeURIComponent(url.pathname)).digest('hex').slice(0, 32)}`;

export function bounded(value, fallback, min = 100, max = 300000) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`超时必须是 ${min}-${max} 的整数毫秒`);
  }
  return Number(value);
}

export function databaseUrl(raw) {
  try {
    const url = new URL(raw);
    const parts = [url.username, url.password, url.pathname.slice(1)].map(decodeURIComponent);
    if (url.protocol !== 'mysql:' || !url.hostname || parts.some((p) => !p || /[<>]/.test(p) || [...p].some((c) => c.charCodeAt(0) < 32))) throw new Error();
    if (/[\\/]/.test(parts[2])) throw new Error();
    if (url.hash || parts[2].includes('..')) throw new Error();
    return url;
  } catch { throw new Error('数据库配置无效：需要含独立账号、密码及库名的 mysql URL；不回显配置值'); }
}

export function sanitize(text, secrets = []) {
  let safe = String(text);
  const variants = secrets.filter(Boolean).flatMap((secret) => {
    let decoded = secret;
    try { decoded = decodeURIComponent(secret); } catch { /* raw value is still removed */ }
    return [secret, decoded, encodeURIComponent(decoded), encodeURIComponent(decoded).replace(/%[A-F0-9]{2}/g, (s) => s.toLowerCase())];
  }).sort((a, b) => b.length - a.length);
  for (const secret of variants) safe = safe.split(secret).join('[REDACTED]');
  return redactSensitive(safe.replace(/(?:mysql|mariadb):\/\/[^\s"'<>]+/gi, '[DATABASE_URL]'));
}

// Always invoke a local executable with argv; no shell, no URL in process arguments.
export function command(executable, args, { cwd, env = process.env, timeout = 60000, secrets = [], signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: 125, timedOut: false, output: '任务已中止，未启动子进程' });
  return new Promise((resolveResult) => {
    let output = '';
    let overflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let terminating = false;
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk) => {
      if (overflow) return;
      output += chunk.toString();
      if (output.length > 65536) { overflow = true; output = '命令输出超出安全长度，原文已隐藏；请按退出码和失败阶段排查'; }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      resolveResult({ code: timedOut ? 124 : (aborted ? 125 : (code ?? 1)), timedOut, output: sanitize(output, secrets) });
    };
    let killTimer;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        const killChild = () => {
          try { child.kill('SIGKILL'); } catch { /* child may already have exited */ }
        };
        killer.once('error', killChild);
        // A restricted Windows account can start taskkill but receive a non-zero
        // exit code. Fall back to Node's process handle so no child is leaked.
        killer.once('close', (code) => { if (code !== 0) killChild(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      killTimer = setTimeout(() => finish(124), 5000);
    };
    const abort = () => { aborted = true; terminate(); };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', () => { output += '\n无法启动本地命令，请检查已锁定工具是否安装'; finish(1); });
    child.on('close', finish);
  });
}

// Never forward database error prose: duplicate keys and SQL excerpts can contain user data.
export function safeDiagnostic(output, stage, migrations = []) {
  const prisma = output.match(/^\s*(?:Error:\s*)?(P\d{4})\b/m)?.[1] ?? 'UNKNOWN';
  const database = output.match(/^Database error code:\s*(\d{1,5})\s*$/m)?.[1] ?? 'UNKNOWN';
  const named = output.match(/^Migration name:\s*([A-Za-z0-9_-]{1,200})\s*$/m)?.[1];
  const migration = migrations.includes(named) ? named : 'UNKNOWN';
  return `迁移失败；阶段=${stage}；迁移=${migration}；Prisma=${prisma}；数据库错误码=${database}；错误正文已隐藏`;
}

export async function reviewHash(root) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const path = resolve(root, relative);
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error('迁移目录不得包含符号链接');
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await visit(name);
      else { hash.update(name); hash.update(await readFile(resolve(root, name))); }
    }
  }
  for (const file of ['prisma.config.ts', 'prisma/schema.prisma', 'package-lock.json']) {
    hash.update(file); hash.update(await readFile(resolve(root, file)));
  }
  await visit('prisma/migrations');
  return hash.digest('hex');
}

export async function migrate({ root, config = 'prisma.config.ts', env, mode = 'deploy', createOnly = false, name, verifyModel = false, timeout }) {
  if (!['deploy', 'dev', 'status'].includes(mode)) throw new Error('不支持的迁移命令');
  if (!['development', 'test', 'production'].includes(env.NODE_ENV)) throw new Error('必须显式指定 NODE_ENV');
  if (mode === 'dev' && env.NODE_ENV !== 'development') throw new Error('migrate dev 只允许隔离 local 开发环境');
  const url = databaseUrl(env.DATABASE_URL);
  const connectMs = bounded(env.MIGRATION_CONNECT_TIMEOUT_MS, 5000, 100, 30000);
  const budget = timeout ?? bounded(env.MIGRATION_TIMEOUT_MS, 60000);
  if (env.PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK) throw new Error('禁止关闭 Prisma 迁移锁');
  for (const key of url.searchParams.keys()) {
    if (!['connect_timeout', 'socket_timeout'].includes(key)) throw new Error('迁移 URL 包含尚未支持的参数；拒绝忽略连接安全设置');
  }
  const deadline = Date.now() + budget;
  // Prisma CLI uses the schema engine, not the application's MariaDB adapter settings.
  url.searchParams.set('connect_timeout', String(Math.max(1, Math.ceil(connectMs / 1000))));
  url.searchParams.set('socket_timeout', String(Math.max(1, Math.ceil(budget / 1000))));
  const secrets = [env.DATABASE_URL, url.username, url.password];
  if (env.SHADOW_DATABASE_URL) {
    const shadow = databaseUrl(env.SHADOW_DATABASE_URL);
    if (shadow.hostname === url.hostname && (shadow.port || '3306') === (url.port || '3306') && shadow.pathname === url.pathname) {
      throw new Error('影子库不得与目标库相同');
    }
    secrets.push(env.SHADOW_DATABASE_URL, shadow.username, shadow.password);
  }
  const args = [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', mode, '--config', resolve(root, config)];
  if (mode === 'dev' && createOnly) args.push('--create-only');
  if (name !== undefined) {
    if (mode !== 'dev' || !createOnly || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error('迁移名称无效，只允许生成阶段使用字母数字下划线和连字符');
    args.push('--name', name);
  }
  let guard;
  const controller = new AbortController();
  const taskTimer = setTimeout(() => { controller.abort(); guard?.destroy(); }, budget);
  try {
    // This guard checks GET_LOCK's return value explicitly. A SQL statement completing
    // does not by itself prove that the database granted an advisory lock.
    guard = await mariadb.createConnection({ host: url.hostname, port: Number(url.port || 3306),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)), connectTimeout: Math.min(connectMs, budget),
      socketTimeout: budget + 1000, allowPublicKeyRetrieval: true });
    guard.on('error', () => controller.abort());
    if (controller.signal.aborted) throw new Error('连接预算已耗尽，任务停止');
    const identity = (await guard.query('SELECT @@server_uuid AS uuid, DATABASE() AS db, @@lower_case_table_names AS folded'))[0];
    const canonical = new URL(url);
    canonical.pathname = Number(identity.folded) === 0 ? identity.db : identity.db.toLowerCase();
    if (mode === 'dev' && env.SHADOW_DATABASE_URL) {
      const shadowUrl = databaseUrl(env.SHADOW_DATABASE_URL);
      if ([...shadowUrl.searchParams.keys()].some((key) => !['connect_timeout', 'socket_timeout'].includes(key))) throw new Error('影子库 URL 包含不支持的连接安全参数');
      let shadowGuard;
      try {
        shadowGuard = await mariadb.createConnection({ host: shadowUrl.hostname, port: Number(shadowUrl.port || 3306),
          user: decodeURIComponent(shadowUrl.username), password: decodeURIComponent(shadowUrl.password),
          database: decodeURIComponent(shadowUrl.pathname.slice(1)), connectTimeout: Math.max(1, Math.min(connectMs, deadline - Date.now())),
          socketTimeout: Math.max(1, Math.min(5000, deadline - Date.now())), allowPublicKeyRetrieval: true });
        shadowGuard.on('error', () => {});
        const shadowIdentity = (await shadowGuard.query('SELECT @@server_uuid AS uuid, DATABASE() AS db'))[0];
        const shadowName = Number(identity.folded) === 0 ? shadowIdentity.db : shadowIdentity.db.toLowerCase();
        if (identity.uuid === shadowIdentity.uuid && decodeURIComponent(canonical.pathname.slice(1)) === shadowName) throw new Error('影子库实际身份与目标相同，禁止使用别名绕过隔离');
      } finally { await shadowGuard?.end().catch(() => shadowGuard.destroy()); }
    }
    if (Number((await guard.query('SELECT GET_LOCK(?, 0) AS acquired', [lockKey(canonical)]))[0].acquired) !== 1) {
      throw new Error('目标库已有迁移执行者，未取得独占迁移锁');
    }
    if (Number((await guard.query("SELECT IS_FREE_LOCK('prisma_migrate') AS available"))[0].available) !== 1) {
      throw new Error('Prisma 迁移锁被占用，停止而非绕过锁');
    }
    if ((await guard.query("SHOW TABLES LIKE '_prisma_migrations'")).length) {
      const directory = config === 'prisma.config.ts' ? resolve(root, 'prisma/migrations') : resolve(dirname(config), 'migrations');
      const applied = await guard.query('SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
      for (const row of applied) {
        if (basename(row.migration_name) !== row.migration_name || /[\\/]/.test(row.migration_name) || ['.', '..'].includes(row.migration_name)) throw new Error('迁移历史标识异常，停止核查');
        let sql;
        try { sql = await readFile(resolve(directory, row.migration_name, 'migration.sql')); }
        catch { throw new Error('已应用的迁移文件缺失，禁止继续部署'); }
        if (createHash('sha256').update(sql).digest('hex') !== row.checksum) throw new Error('已应用迁移 checksum 不一致，禁止继续部署');
      }
    }
    if (verifyModel) {
      const diff = await modelCovered({ root, env, timeout: Math.max(1, deadline - Date.now()), signal: controller.signal });
      if (diff.code !== 0) return { code: diff.timedOut ? 124 : 2, timedOut: diff.timedOut,
        output: '模型与已审阅迁移目标不一致或核验失败；先生成/审阅迁移，禁止直接应用\n' + diff.output };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { code: 124, timedOut: true, output: '连接/锁核验超出总预算，状态须核实' };
    const result = await command(process.execPath, args, { cwd: root, env: { ...env, DATABASE_URL: url.toString() }, timeout: remaining, secrets, signal: controller.signal });
    if (controller.signal.aborted) return { code: Date.now() >= deadline ? 124 : 125, timedOut: Date.now() >= deadline,
      output: '迁移总预算耗尽或锁连接中断，数据库状态未知，停止并核查后再操作' };
    if (result.code !== 0) {
      const directory = config === 'prisma.config.ts' ? resolve(root, 'prisma/migrations') : resolve(dirname(config), 'migrations');
      const names = (await readdir(directory, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
      result.output = safeDiagnostic(result.output, mode, names);
    }
    return result;
  } catch (error) {
    // The driver can reject a stalled initial handshake just before the task timer fires.
    // If its connection limit was capped by the task budget, this is a task timeout.
    const timedOut = Date.now() >= deadline || (!guard && connectMs >= budget && error.code === 'ER_CONNECTION_TIMEOUT');
    return { code: timedOut ? 124 : 1, timedOut, output: sanitize(error.message, secrets) };
  } finally {
    clearTimeout(taskTimer);
    guard?.destroy(); // MySQL releases named locks when this owning connection closes.
  }
}

export async function modelCovered({ root, env, timeout, signal }) {
  const target = databaseUrl(env.DATABASE_URL);
  const shadow = databaseUrl(env.SHADOW_DATABASE_URL);
  const result = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'diff',
    '--from-migrations', resolve(root, 'prisma/migrations'), '--to-schema', resolve(root, 'prisma/schema.prisma'),
    '--config', resolve(root, 'prisma.config.ts'), '--exit-code'],
  { cwd: root, env, timeout: timeout ?? bounded(env.MIGRATION_TIMEOUT_MS, 60000), signal,
    secrets: [env.DATABASE_URL, env.SHADOW_DATABASE_URL, target.username, target.password, shadow.username, shadow.password] });
  if (result.code !== 0) result.output = safeDiagnostic(result.output, 'diff');
  return result;
}
