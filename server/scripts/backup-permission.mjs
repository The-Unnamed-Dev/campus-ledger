import 'reflect-metadata';
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { redactSensitive } from '../src/common/logging/redact.ts';
import { operatorIdentity } from './admin-account.mjs';
import { assertBuilt, assertTarget, readStateConfig } from './dev-account.mjs';

export const OPERATIONS = ['grant', 'revoke'];
export const PERMISSIONS = ['backup_read', 'backup_trigger', 'account_export'];
const ACCOUNT = /^[a-z][a-z0-9_]{3,31}$/;
const INSTANCE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DEPLOYED_DATABASES = { production: 'campus_ledger_prod', test: 'campus_ledger_test' };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REASON_MAX = 120;

const FIELD_MAP = {
  backup_read: 'backupRead',
  backup_trigger: 'backupTrigger',
  account_export: 'accountExport',
};

export function parseArgs(argv) {
  const [operation, account, permission, ...rest] = argv;
  if (!OPERATIONS.includes(operation) || !PERMISSIONS.includes(permission)) {
    throw new Error(
      '用法：npm --prefix server run admin:backup-perm -- grant|revoke <账号> <权限> --confirm <库名> [--instance-uuid <UUID>] [--reason <说明>]',
    );
  }
  let confirm;
  let reason;
  let instanceUuid;
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`参数 ${flag} 缺少取值`);
    if (flag === '--confirm') confirm = value;
    else if (flag === '--reason') reason = value;
    else if (flag === '--instance-uuid') instanceUuid = value;
    else throw new Error(`不支持的参数 ${flag}`);
  }
  if (!ACCOUNT.test(account ?? '')) {
    throw new Error('账号必须是 4~32 位的规范账号（小写字母开头，字母数字下划线）');
  }
  if (!confirm) {
    throw new Error('缺少 --confirm <库名>；脚本不会猜测目标库');
  }
  if (instanceUuid !== undefined && !INSTANCE_UUID.test(instanceUuid)) throw new Error('实例 UUID 格式非法');
  if (
    reason !== undefined &&
    (reason.trim() === '' || Array.from(reason).length > REASON_MAX || /[\p{Cc}\p{Cs}]/u.test(reason))
  ) {
    throw new Error(`--reason 必须是 1~${REASON_MAX} 个可打印字符`);
  }
  return { operation, account, permission, confirm, reason: reason?.trim(), instanceUuid };
}

export function assertDeployedTarget({ nodeEnv, databaseUrl, confirm, instanceUuid, reason }) {
  const database = Object.hasOwn(DEPLOYED_DATABASES, nodeEnv) ? DEPLOYED_DATABASES[nodeEnv] : undefined;
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('缺少有效的 BACKUP_PERMISSION_DATABASE_URL 运维连接串');
  }
  if (!database || confirm !== database || url.protocol !== 'mysql:' || !LOOPBACK.has(url.hostname) ||
      url.pathname !== `/${database}` || url.search || url.hash || !url.username || !url.password ||
      !INSTANCE_UUID.test(instanceUuid ?? '') || !reason) {
    throw new Error('部署库操作要求显式确认本机环境、目标库、实例 UUID 与变更用途');
  }
  return { database, databaseUrl, instanceUuid };
}

export async function changeBackupPermission({
  prisma,
  operation,
  account,
  permission,
  operator,
  reason,
  target,
  makeId = () => randomBytes(16).toString('hex'),
  now = () => new Date(),
}) {
  const field = FIELD_MAP[permission];
  if (!field) throw new Error('未知权限');
  const targetValue = operation === 'grant';

  return prisma.$transaction(async (tx) => {
    if (target?.instanceUuid) {
      const [connected] = await tx.$queryRaw`SELECT DATABASE() AS db, @@global.server_uuid AS uuid`;
      if (connected?.db !== target.database || connected.uuid !== target.instanceUuid) {
        throw new Error('实际连接的数据库或实例 UUID 与确认值不一致');
      }
    }
    const [user] = await tx.$queryRaw`
      SELECT id, role, security_version AS securityVersion FROM users WHERE account = ${account} FOR UPDATE`;
    if (!user || user.role !== 'admin') {
      return { outcome: 'not_admin' };
    }
    const existing = await tx.adminBackupPermission.findUnique({ where: { userId: user.id } });
    const current = existing ? existing[field] : false;
    if (current === targetValue) {
      return { outcome: 'unchanged', userId: user.id, permission };
    }
    await tx.adminBackupPermission.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        backupRead: field === 'backupRead' ? targetValue : false,
        backupTrigger: field === 'backupTrigger' ? targetValue : false,
        accountExport: field === 'accountExport' ? targetValue : false,
      },
      update: { [field]: targetValue },
    });
    if (!targetValue) {
      if (user.securityVersion >= 2147483647) throw new Error('安全版本已达上限，权限变更已撤销');
      await tx.user.update({
        where: { id: user.id },
        data: { securityVersion: { increment: 1 } },
        select: { id: true },
      });
    }
    await tx.backupExportAudit.createMany({
      data: {
        id: makeId(),
        actorId: null,
        operator,
        targetUserId: user.id,
        jobId: null,
        scope: 'permission',
        action: `${operation}:${permission}`,
        purpose: reason ?? null,
        outcome: 'succeeded',
        reason: null,
        artifactDigest: null,
        createdAt: now(),
      },
    });
    return { outcome: operation === 'grant' ? 'granted' : 'revoked', userId: user.id, permission };
  });
}

const OUTCOME_TEXT = {
  granted: '已授予备份/导出权限并记录审计',
  revoked: '已收回备份/导出权限并记录审计',
  unchanged: '目标权限已是当前值，未做修改',
  not_admin: '账号不存在或不是管理员，未做任何修改',
};

export function formatOutcome(result) {
  const text = OUTCOME_TEXT[result.outcome];
  if (!text) throw new Error('权限变更结果未知');
  return `${text}：outcome=${result.outcome}`;
}

export function exitCodeFor(result) {
  if (!OUTCOME_TEXT[result.outcome]) return 1;
  return result.outcome === 'not_admin' ? 2 : 0;
}

async function main() {
  const input = parseArgs(process.argv.slice(2));
  assertBuilt();
  const nodeEnv = process.env.NODE_ENV;
  const databaseUrl = process.env.BACKUP_PERMISSION_DATABASE_URL;
  const target = databaseUrl !== undefined || input.instanceUuid !== undefined || nodeEnv === 'production'
    ? assertDeployedTarget({ nodeEnv, databaseUrl, ...input })
    : assertTarget({ nodeEnv, config: await readStateConfig(), confirm: input.confirm });
  const { loadConfig } = await import('../dist/config/env.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const prisma = new PrismaService(loadConfig({ ...process.env, DATABASE_URL: target.databaseUrl }));
  let result;
  try {
    result = await changeBackupPermission({
      prisma,
      operation: input.operation,
      account: input.account,
      permission: input.permission,
      operator: operatorIdentity(),
      reason: input.reason,
      target,
    });
  } catch (error) {
    const code =
      error && typeof error === 'object' && typeof error.code === 'string' && /^P\d{4}$/.test(error.code)
        ? error.code
        : 'UNKNOWN';
    const driver = error?.meta?.driverAdapterError?.cause?.originalCode ?? error?.meta?.code;
    const diagnostic = /^\d{1,5}$/.test(String(driver)) ? `, driver=${driver}` : '';
    throw new Error(`权限变更失败，未确认写入（code=${code}${diagnostic}）；请核对目标实例、权限与迁移状态`, { cause: error });
  } finally {
    try {
      await prisma.$disconnect();
    } catch {
      console.error('资源关闭未完成，请检查本地数据库连接；业务结果不受影响');
    }
  }
  console.log(formatOutcome(result));
  process.exitCode = exitCodeFor(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    const raw = error instanceof Error ? error.message : '未知错误';
    console.error(`备份导出权限变更失败：${redactSensitive(raw)}`);
    process.exitCode = 1;
  }
}
