import 'reflect-metadata';
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { redactSensitive } from '../src/common/logging/redact.ts';

// 手动执行的联调账号初始化；不在服务启动、迁移、CI 或 preflight 路径上。
export const E2E_ACCOUNT = 'campus_e2e';
const stateFile = new URL('../.env.local-db.json', import.meta.url);
const serverRoot = fileURLToPath(new URL('../', import.meta.url));
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const BUILT_MODULES = [
  'dist/app.module.js', 'dist/config/env.js', 'dist/prisma/prisma.service.js',
  'dist/auth/password-hasher.js', 'dist/auth/auth-rate-limiter.js',
  'dist/auth/password-policy.js',
];

function localUrl(raw, field) {
  if (typeof raw !== 'string' || !raw.startsWith('mysql://')) {
    throw new Error(`${field} 必须是隔离本地库的 mysql:// 连接串`);
  }
  let url;
  try { url = new URL(raw); }
  catch { throw new Error(`${field} 连接串非法`); }
  if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(`${field} 只允许 db:local 的本机回环地址，拒绝生产/演示库`);
  }
  return url;
}

export function assertTarget({ nodeEnv, config, confirm }) {
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error('仅 development/test 环境可执行，生产与演示环境禁止');
  }
  if (!config || typeof config !== 'object') throw new Error('缺少隔离本地库配置');
  if (config.NODE_ENV !== 'development' && config.NODE_ENV !== 'test') {
    throw new Error('目标配置不是开发/测试环境');
  }
  // db:local 生成的配置同时含目标库、迁移库与影子库；三者都必须是本机回环，
  // 避免只把 NODE_ENV 保留为 development 就能把账号写进演示/生产库。
  for (const field of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'SHADOW_DATABASE_URL']) {
    localUrl(config[field], field);
  }
  const url = new URL(config.DATABASE_URL);
  let database;
  try { database = decodeURIComponent(url.pathname.slice(1)); }
  catch { throw new Error('目标库名编码非法'); }
  if (!/^[a-z][a-z0-9_]{0,63}$/i.test(database) || !confirm || confirm !== database) {
    throw new Error('目标库确认不一致，请用 --confirm <隔离库名> 显式确认');
  }
  return { database, databaseUrl: config.DATABASE_URL };
}

export function readPassword(raw) {
  if (typeof raw !== 'string') throw new Error('联调密码无效');
  // 只去掉配置文件里常见的末尾换行，不裁剪空格或改变大小写。
  const password = raw.replace(/\r?\n$/, '');
  if (Array.from(password).length < 6 || Array.from(password).length > 128 ||
    /[\p{Cc}\p{Cs}]/u.test(password)) {
    throw new Error('联调密码不符合项目密码规则');
  }
  return password;
}

// 密码与 DATABASE_URL、HMAC 密钥同源，都来自被 Git 忽略的 server/.env。
export function readPasswordFromEnv(source = process.env) {
  const raw = source.E2E_ACCOUNT_PASSWORD;
  if (typeof raw !== 'string' || raw === '') {
    throw new Error('缺少 E2E_ACCOUNT_PASSWORD（请写入受保护的 server/.env，不进仓库与日志）');
  }
  return readPassword(raw);
}

export function assertBuilt(root = serverRoot, files = BUILT_MODULES) {
  for (const file of files) {
    if (!existsSync(resolve(root, file))) {
      throw new Error('服务端尚未编译或产物不完整，请先执行 npm --prefix server run build');
    }
  }
}

export async function readStateConfig(statePath = stateFile) {
  let raw;
  try { raw = await readFile(statePath, 'utf8'); }
  catch { throw new Error('缺少隔离本地库配置；请保持 npm --prefix server run db:local 运行'); }
  try { return JSON.parse(raw); }
  catch { throw new Error('隔离本地库配置无法解析'); }
}

export async function initializeAccount({ prisma, hasher, makeId, account = E2E_ACCOUNT, password }) {
  const existing = await prisma.user.findUnique({ where: { account }, select: { id: true } });
  if (existing) return { outcome: 'exists', userId: existing.id };
  const passwordHash = await hasher.hash(password);
  try {
    const user = await prisma.user.create({
      data: { id: makeId(), account, passwordHash }, select: { id: true },
    });
    return { outcome: 'created', userId: user.id };
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'P2002') return { outcome: 'conflict' };
    throw error;
  }
}

const OUTCOME_TEXT = {
  created: '联调账号已创建',
  exists: '联调账号已存在，未修改任何数据',
  conflict: '并发账号冲突，本进程未确认账号状态，请以原请求核对',
};

export function formatOutcome(result) {
  const text = OUTCOME_TEXT[result.outcome];
  if (!text) throw new Error('联调账号初始化结果未知，不能伪报成功');
  return `${text}：outcome=${result.outcome}`;
}

export function exitCodeFor(result) {
  if (!OUTCOME_TEXT[result.outcome]) return 1;
  return result.outcome === 'conflict' ? 2 : 0;
}

export function formatFailure(error) {
  const raw = error instanceof Error ? error.message : '未知错误';
  // 错误文案本身不拼接连接串；脱敏器作为第二道防线，避免未来回归。
  return `联调账号初始化失败：${redactSensitive(raw)}`;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length !== 2 || argv[0] !== '--confirm') {
    throw new Error('用法：npm --prefix server run account:init -- --confirm <隔离库名>');
  }
  const password = readPasswordFromEnv();
  assertBuilt();
  const config = await readStateConfig();
  const target = assertTarget({ nodeEnv: process.env.NODE_ENV, config, confirm: argv[1] });
  const { validPassword } = await import('../dist/auth/password-policy.js');
  if (!validPassword(password, E2E_ACCOUNT)) throw new Error('联调密码命中弱口令规则');
  process.env.DATABASE_URL = target.databaseUrl;
  const { Test } = await import('@nestjs/testing');
  const { loadConfig, APP_CONFIG } = await import('../dist/config/env.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { PASSWORD_ENGINE, PasswordHasher, scryptEngine } = await import('../dist/auth/password-hasher.js');
  const { authId } = await import('../dist/auth/auth-rate-limiter.js');
  const module = await Test.createTestingModule({ providers: [
    { provide: APP_CONFIG, useValue: loadConfig() },
    { provide: PASSWORD_ENGINE, useValue: scryptEngine },
    PrismaService, PasswordHasher,
  ] }).compile();
  let app, result;
  try {
    app = module.createNestApplication({ logger: false });
    await app.init();
    result = await initializeAccount({
      prisma: app.get(PrismaService), hasher: app.get(PasswordHasher),
      makeId: authId, account: E2E_ACCOUNT, password,
    });
  } catch (error) {
    // 底层驱动异常可能带连接串、账号或凭据；对外只保留允许的诊断码。
    const code = error && typeof error === 'object' && typeof error.code === 'string' && /^P\d{4}$/.test(error.code)
      ? error.code : 'UNKNOWN';
    throw new Error(`隔离库操作失败，未确认写入（code=${code}）；请核对 db:local 与迁移状态`, { cause: error });
  } finally {
    try { await app?.close(); }
    catch { console.error('资源关闭未完成，请检查本地数据库连接；业务结果不受影响'); }
  }
  console.log(formatOutcome(result));
  process.exitCode = exitCodeFor(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch (error) {
    console.error(formatFailure(error));
    process.exitCode = 1;
  }
}
