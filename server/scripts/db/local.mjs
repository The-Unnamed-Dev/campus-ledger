import { writeFile, unlink } from 'node:fs/promises';
import { startInstance } from './instance.mjs';
import { command } from './command.mjs';
import { fileURLToPath } from 'node:url';

const state = new URL('../../.env.local-db.json', import.meta.url);
let instance;
let wrote = false;
try {
  if (process.argv.slice(2).some((arg) => arg !== '--check')) throw new Error('不支持的参数');
  instance = await startInstance();
  const db = await instance.createDatabase(), shadow = await instance.createDatabase();
  const env = { NODE_ENV: 'development', DATABASE_URL: await instance.runtimeUrl(db, { databaseWide: true }),
    MIGRATION_DATABASE_URL: instance.url(db), SHADOW_DATABASE_URL: instance.url(shadow) };
  await writeFile(state, JSON.stringify(env, null, 2), { mode: 0o600, flag: 'wx' });
  wrote = true;
  if (process.platform === 'win32') {
    const identity = await command('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
    const sid = identity.output.match(/S-1-5-[\d-]+/)?.[0];
    if (!sid) throw new Error('无法识别本机用户');
    const acl = await command('icacls.exe', [fileURLToPath(state), '/inheritance:r', '/grant:r', `*${sid}:(F)`]);
    if (acl.code !== 0) throw new Error('无法保护本地配置');
  }
  console.log('隔离 MySQL 已就绪；配置在 server/.env.local-db.json（凭据文件，不入 Git）。Ctrl+C 停止并删除本次一次性数据。');
  if (!process.argv.includes('--check')) await new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); });
  await unlink(state);
  wrote = false;
} catch { console.error('本地数据库准备失败；检查固定版本 MySQL、Docker 或已有配置文件。未连接既有数据库'); process.exitCode = 1; }
finally { if (wrote) await unlink(state); await instance?.dispose(); }
