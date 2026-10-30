import 'dotenv/config';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, reviewHash, databaseUrl, bounded } from './command.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const mode = args.shift();
let name;
const nameIndex = args.indexOf('--name');
if (nameIndex >= 0) { name = args[nameIndex + 1]; args.splice(nameIndex, 2); }
const stamp = resolve(root, '.env.migration-review.json');

try {
  if (mode === 'review') {
    if (args.length || nameIndex >= 0 || process.env.NODE_ENV !== 'development') throw new Error('审阅确认仅允许 NODE_ENV=development，不接受额外参数');
    await writeFile(stamp, JSON.stringify({ hash: await reviewHash(root) }), { mode: 0o600 });
    console.log('已记录手工审阅的模型、配置、lockfile 和全部迁移；输入变化后须重新审阅');
  } else {
    if (args.some((a) => a !== '--create-only') || args.length > 1 || (args.length && mode !== 'dev')) throw new Error('不支持的参数；仅 dev 可加 --create-only');
    if (nameIndex >= 0 && (mode !== 'dev' || !args.includes('--create-only') || !name || !/^[A-Za-z0-9_-]{1,64}$/.test(name))) throw new Error('名称只允许在生成阶段指定，使用字母数字下划线和连字符');
    if (mode === 'dev' && args.includes('--create-only') && !name) throw new Error('生成阶段必须提供 --name，避免交互提示悬挂');
    const env = { ...process.env, DATABASE_URL: process.env.MIGRATION_DATABASE_URL };
    databaseUrl(env.DATABASE_URL);
    const deadline = Date.now() + bounded(env.MIGRATION_TIMEOUT_MS, 60000);
    const remaining = () => Math.max(1, deadline - Date.now());
    if (mode === 'dev') {
      const hasMigrations = (await readdir(resolve(root, 'prisma/migrations'), { withFileTypes: true })).some((e) => e.isDirectory());
      if (hasMigrations) {
        let review;
        try { review = JSON.parse(await readFile(stamp, 'utf8')); } catch { throw new Error('须先审阅 SQL 并执行 db:migrate:review'); }
        if (review.hash !== await reviewHash(root)) throw new Error('审阅后输入已改变；请重新生成/审阅并确认，禁止直接应用');
      }
      if (!process.env.SHADOW_DATABASE_URL) throw new Error('dev 必须显式提供独立 SHADOW_DATABASE_URL');
      if (!args.includes('--create-only')) {
        if (!hasMigrations) throw new Error('新迁移必须先 --create-only 生成并审阅');
      }
    }
    const result = await migrate({ root, env, mode, name, createOnly: args.includes('--create-only'),
      verifyModel: mode === 'dev' && !args.includes('--create-only'), timeout: remaining() });
    console.log(result.output);
    if (result.timedOut) console.error('迁移任务超时；数据库状态未知。先核实原会话、结构和历史，禁止自动重试');
    if (result.code !== 0) console.error('迁移未成功，停止后续流程；按数据库迁移 Runbook 核查状态');
    process.exitCode = result.code;
  }
} catch (error) {
  // Internal/IO errors can contain machine paths; configuration errors never echo values.
  console.error(error.code ? '命令前置检查失败，请检查配置文件和本地工具' : error.message);
  process.exitCode = 2;
}
