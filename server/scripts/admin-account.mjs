import 'reflect-metadata';
import 'dotenv/config';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { redactSensitive } from '../src/common/logging/redact.ts';
import { assertTarget, readStateConfig, assertBuilt } from './dev-account.mjs';

/**
 * 管理员账号的发放与收回（#105）。
 *
 * 这是**唯一**能让一个账号获得 `role='admin'` 的路径：公开注册接口永远只创建 `role='user'`，
 * 管理台也没有提权接口。脚本不放进服务启动、迁移、CI 或 preflight，只能由开发者手动执行。
 *
 * 安全护栏全部复用 dev-account.mjs 的导出，而不是各写一份：
 * 两套「只允许本机隔离库」的判断一旦漂移，就有一条能把管理员写进演示/生产库。
 */
export const OPERATIONS = ['grant', 'revoke'];
export const TARGET_ROLE = { grant: 'admin', revoke: 'user' };
const ACCOUNT = /^[a-z][a-z0-9_]{3,31}$/;
const REASON_MAX = 200;

export function parseArgs(argv) {
  const [operation, account, ...rest] = argv;
  if (!OPERATIONS.includes(operation)) {
    throw new Error('用法：npm --prefix server run admin:role -- grant|revoke <账号> --confirm <隔离库名> [--reason <说明>]');
  }
  let confirm, reason;
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index], value = rest[index + 1];
    if (value === undefined) throw new Error(`参数 ${flag} 缺少取值`);
    if (flag === '--confirm') confirm = value;
    else if (flag === '--reason') reason = value;
    else throw new Error(`不支持的参数 ${flag}`);
  }
  if (!ACCOUNT.test(account ?? '')) throw new Error('账号必须是 4~32 位的规范账号（小写字母开头，字母数字下划线）');
  if (!confirm) throw new Error('缺少 --confirm <隔离库名>；脚本不会猜测目标库');
  // 说明是可选的，但一旦给出就要落在审计里；不做静默截断，超长直接失败。
  if (reason !== undefined && (reason.trim() === '' || Array.from(reason).length > REASON_MAX ||
    /[\p{Cc}\p{Cs}]/u.test(reason))) throw new Error(`--reason 必须是 1~${REASON_MAX} 个可打印字符`);
  return { operation, account, confirm, reason: reason?.trim() };
}

export const OPERATOR_MAX = 64;
const OPERATOR_PREFIX = 'script:';

/**
 * 审计里的执行者：脚本由开发者手动执行，没有对应的登录用户，如实记录系统身份。
 *
 * 两段各自合法不代表拼起来放得下：`script:` + 48 + `@` + 32 = 88 > VARCHAR(64)。
 * 超长会在审计写入时抛错并回滚整个授权事务，所以这里按列宽收敛，
 * 且**优先保留系统用户、截断主机名**——出问题时先要知道是谁执行的。
 */
export function operatorIdentity(user = process.env.USERNAME ?? process.env.USER, host = hostname()) {
  const name = typeof user === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(user) ? user : 'unknown';
  const machine = typeof host === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(host) ? host : 'unknown';
  const room = OPERATOR_MAX - OPERATOR_PREFIX.length - 1 - name.length;
  if (room < 1) {
    // 用户名本身就吃掉了全部预算：保住用户名，主机名退化为 unknown 而不是把两者都截断。
    return `${OPERATOR_PREFIX}${name.slice(0, OPERATOR_MAX - OPERATOR_PREFIX.length)}`.slice(0, OPERATOR_MAX);
  }
  return `${OPERATOR_PREFIX}${name}@${machine.slice(0, room)}`;
}

/**
 * 授予/收回的核心事务。调用方必须已确认目标库。
 *
 * 收回时递增安全版本并撤销该账号全部会话：管理员权限不是「下次登录才失效」的标记，
 * 被收回的账号不能继续用已经签发的令牌行使管理能力。
 */
export async function changeRole({ prisma, operation, account, operator, reason, makeId = () => randomBytes(16).toString('hex'),
  now = () => new Date() }) {
  const role = TARGET_ROLE[operation];
  if (!role) throw new Error('未知操作');
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { account }, select: { id: true, role: true, securityVersion: true } });
    if (!user) return { outcome: 'missing' };
    if (user.role === role) return { outcome: 'unchanged', userId: user.id, role };
    let securityVersion = user.securityVersion;
    if (operation === 'revoke') {
      if (securityVersion >= 2147483646) throw new Error('安全版本已达上限，无法收回；请先按恢复流程处理');
      securityVersion += 1;
      await tx.user.update({ where: { id: user.id }, data: { role, securityVersion } });
      await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now() } });
    } else {
      await tx.user.update({ where: { id: user.id }, data: { role } });
    }
    await tx.adminRoleAudit.create({ data: {
      id: makeId(), operator, targetId: user.id, targetAccount: account, operation,
      previousRole: user.role, role, securityVersion, reason: reason ?? '',
    } });
    return { outcome: operation === 'grant' ? 'granted' : 'revoked', userId: user.id, role, securityVersion };
  });
}

const OUTCOME_TEXT = {
  granted: '已授予管理员角色，并写入审计',
  revoked: '已收回管理员角色、撤销其全部会话，并写入审计',
  unchanged: '账号角色已是目标值，未做任何修改，也未写审计',
  missing: '账号不存在，未做任何修改',
};

export function formatOutcome(result) {
  const text = OUTCOME_TEXT[result.outcome];
  if (!text) throw new Error('管理员角色变更结果未知，不能伪报成功');
  return `${text}：outcome=${result.outcome}`;
}

export function exitCodeFor(result) {
  if (!OUTCOME_TEXT[result.outcome]) return 1;
  return result.outcome === 'missing' ? 2 : 0;
}

export function formatFailure(error) {
  const raw = error instanceof Error ? error.message : '未知错误';
  // 与 dev-account 一致：错误文案不拼接连接串，脱敏器作为第二道防线。
  return `管理员角色变更失败：${redactSensitive(raw)}`;
}

async function main() {
  const input = parseArgs(process.argv.slice(2));
  assertBuilt();
  const config = await readStateConfig();
  const target = assertTarget({ nodeEnv: process.env.NODE_ENV, config, confirm: input.confirm });
  process.env.DATABASE_URL = target.databaseUrl;
  const { Test } = await import('@nestjs/testing');
  const { loadConfig, APP_CONFIG } = await import('../dist/config/env.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const module = await Test.createTestingModule({ providers: [
    { provide: APP_CONFIG, useValue: loadConfig() }, PrismaService,
  ] }).compile();
  let app, result;
  try {
    app = module.createNestApplication({ logger: false });
    await app.init();
    result = await changeRole({ prisma: app.get(PrismaService), operation: input.operation,
      account: input.account, operator: operatorIdentity(), reason: input.reason });
  } catch (error) {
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
