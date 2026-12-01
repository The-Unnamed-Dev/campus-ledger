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
      '用法：npm --prefix server run admin:backup-perm -- grant|revoke <账号> <backup_read|backup_trigger|account_export> --confirm <隔离库名> [--reason <说明>]',
    );
  }
  let confirm;
  let reason;
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`参数 ${flag} 缺少取值`);
    if (flag === '--confirm') confirm = value;
    else if (flag === '--reason') reason = value;
    else throw new Error(`不支持的参数 ${flag}`);
  }
  if (!ACCOUNT.test(account ?? '')) {
    throw new Error('账号必须是 4~32 位的规范账号（小写字母开头，字母数字下划线）');
  }
  if (!confirm) {
    throw new Error('缺少 --confirm <隔离库名>；脚本不会猜测目标库');
  }
  if (
    reason !== undefined &&
    (reason.trim() === '' || Array.from(reason).length > REASON_MAX || /[\p{Cc}\p{Cs}]/u.test(reason))
  ) {
    throw new Error(`--reason 必须是 1~${REASON_MAX} 个可打印字符`);
  }
  return { operation, account, permission, confirm, reason: reason?.trim() };
}

export async function changeBackupPermission({
  prisma,
  operation,
  account,
  permission,
  operator,
  reason,
  makeId = () => randomBytes(16).toString('hex'),
  now = () => new Date(),
}) {
  const field = FIELD_MAP[permission];
  if (!field) throw new Error('未知权限');
  const targetValue = operation === 'grant';

  return prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { account },
      select: { id: true, role: true },
    });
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
    await tx.backupExportAudit.create({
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
  const config = await readStateConfig();
  const target = assertTarget({ nodeEnv: process.env.NODE_ENV, config, confirm: input.confirm });
  process.env.DATABASE_URL = target.databaseUrl;
  const { Test } = await import('@nestjs/testing');
  const { loadConfig, APP_CONFIG } = await import('../dist/config/env.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const module = await Test.createTestingModule({
    providers: [{ provide: APP_CONFIG, useValue: loadConfig() }, PrismaService],
  }).compile();
  let app;
  let result;
  try {
    app = module.createNestApplication({ logger: false });
    await app.init();
    result = await changeBackupPermission({
      prisma: app.get(PrismaService),
      operation: input.operation,
      account: input.account,
      permission: input.permission,
      operator: operatorIdentity(),
      reason: input.reason,
    });
  } catch (error) {
    const code =
      error && typeof error === 'object' && typeof error.code === 'string' && /^P\d{4}$/.test(error.code)
        ? error.code
        : 'UNKNOWN';
    throw new Error(`隔离库操作失败，未确认写入（code=${code}）；请核对 db:local 与迁移状态`, { cause: error });
  } finally {
    try {
      await app?.close();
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
