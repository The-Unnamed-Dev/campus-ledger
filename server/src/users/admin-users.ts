import { AdminPageQuery, adminListPage } from '../common/admin-page.js';
import { Body, Controller, Get, Headers, Injectable, Module, Param, Patch, Query, Req } from '@nestjs/common';
import { IsBoolean, IsInt, IsISO8601, IsOptional, Matches, Max, Min } from 'class-validator';
import { createHmac } from 'node:crypto';
import { requireAdmin } from '../auth/admin-role.js';
import { sha256 } from '../auth/auth-config.js';
import { AuthProblem, unavailable } from '../auth/auth-error.js';
import { AuthModule } from '../auth/auth.module.js';
import { authId } from '../auth/auth-rate-limiter.js';
import { AuthStore, type AuthTransaction } from '../auth/auth-store.js';
import { requestKey } from '../auth/registration.dto.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { isSessionLive, SessionService, type Identity } from '../auth/session.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { ProfilePatchDto } from './profile.dto.js';

const MAX_VERSION = 2147483646;
const PAGE_SIZE = 30;
const DAY_MS = 86_400_000;

class SearchUsers extends AdminPageQuery {
  /** 账号前缀。与 id、nickname 三者可同时给出，条件取交集。 */
  @IsOptional() @Matches(/^[a-z][a-z0-9_]{0,31}$/)
  account?: string;

  /** 精确的用户 ID。与账号前缀不同，这是不可猜测的标识，只接受完整 32 位十六进制。 */
  @IsOptional() @Matches(/^[a-f0-9]{32}$/)
  id?: string;

  /** 昵称子串。昵称是用户可写字段，因此只做包含匹配，不做前缀。 */
  @IsOptional() @Matches(/^[^\p{Cc}\p{Cs}]{1,20}$/u)
  nickname?: string;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true })
  from?: string;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true })
  to?: string;
}

class UserId {
  @Matches(/^[a-f0-9]{32}$/)
  id!: string;
}

class SetUserStatus {
  @IsBoolean()
  enabled!: boolean;

  @IsInt() @Min(0) @Max(MAX_VERSION)
  version!: number;
}

const publicUser = {
  id: true, account: true, role: true, createdAt: true, enabled: true, securityVersion: true,
  profile: { select: { nickname: true, school: true, grade: true, version: true } },
} as const;

const auditFields = {
  id: true, actorId: true, operation: true, changedFields: true,
  enabled: true, version: true, announcementId: true, createdAt: true,
} as const;

function identity(request: AuthenticatedRequest): Identity {
  if (!request.identity) throw unavailable();
  return request.identity;
}

function fingerprint(key: string, parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}

interface UserRow {
  id: string; account: string; role: string; createdAt: Date; enabled: boolean; securityVersion: number;
  profile: { nickname: string | null; school: string | null; grade: string | null; version: number } | null;
}

/**
 * 在线状态：该账号是否存在任一「仍可用于鉴权」的会话。
 *
 * 判据复用鉴权自身的 isSessionLive，避免管理台另立一套「最近活动」定义。
 * 这是**推导值**，不是存储字段——按 issue 要求不新增 users 列。
 */
async function onlineMap(tx: AuthTransaction, users: UserRow[], now: Date): Promise<Map<string, boolean>> {
  const online = new Map<string, boolean>(users.map((user) => [user.id, false]));
  const candidates = users.filter((user) => user.enabled);
  if (candidates.length === 0) return online;
  const sessions = await tx.authSession.findMany({
    where: { userId: { in: candidates.map((user) => user.id) }, revokedAt: null },
    select: { userId: true, securityVersion: true, expiresAt: true, lastUsedAt: true, revokedAt: true },
  });
  const byId = new Map(candidates.map((user) => [user.id, user]));
  for (const session of sessions) {
    const user = byId.get(session.userId);
    if (user && isSessionLive(user, session, now)) online.set(user.id, true);
  }
  return online;
}

@Injectable()
export class AdminUsers {
  constructor(private readonly store: AuthStore, private readonly sessions: SessionService) {}

  private async authorizeRead(tx: AuthTransaction, actor: Identity) {
    await this.sessions.authorizeRead(tx, actor);
    await requireAdmin(tx, actor.userId);
  }

  async list(actor: Identity, query: SearchUsers) {
    // 取一次 now，事务内外都用它：在线状态的判据必须落在同一时刻，否则同一页里前后两行会按不同时间判断。
    const now = new Date();
    return this.store.transaction(async (tx) => {
      await this.authorizeRead(tx, actor);
      const start = query.from ? new Date(query.from) : undefined;
      const end = query.to ? new Date(query.to) : undefined;
      if ((start && start.getUTCFullYear() < 1000) || (end && end.getUTCFullYear() < 1000) ||
        (start && end && start > end)) throw new AuthProblem('ADMIN_USER_INVALID');
      // `to` 含当天：查询区间按 [from 00:00:00.000, to 次日 00:00:00.000) 处理（UTC）。
      // 9999-12-31 的次日超出可表示的日期范围，改用当日最后一毫秒作为闭区间上界。
      const endExclusive = end ? new Date(end.getTime() + DAY_MS) : undefined;
      const endFilter = endExclusive === undefined ? undefined
        : endExclusive.getUTCFullYear() <= 9999 ? { lt: endExclusive }
          : { lte: new Date(end!.getTime() + DAY_MS - 1) };
      const match: Prisma.UserWhereInput = {
        account: query.account ? { startsWith: query.account } : undefined,
        id: query.id,
        profile: query.nickname ? { is: { nickname: { contains: query.nickname } } } : undefined,
        createdAt: { gte: start, ...endFilter },
      };
      const cursor = query.before ? await tx.user.findFirst({
        where: { ...match, id: query.before }, select: { id: true, createdAt: true },
      }) : null;
      if (query.before && !cursor) throw new AuthProblem('ADMIN_USER_INVALID');
      const result = await adminListPage(query.page, PAGE_SIZE,
        () => tx.user.count({ where: match }),
        window => tx.user.findMany({
          where: { ...match, ...(cursor ? { OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ] } : {}) },
          select: publicUser, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...window,
        }));
      const items = result.items as UserRow[];
      const online = await onlineMap(tx, items, now);
      return {
        ...result,
        items: items.map((user) => ({ ...user, online: online.get(user.id) ?? false })),
      };
    }, query.page ? 'RepeatableRead' : 'ReadCommitted');
  }

  audit(actor: Identity, targetId: string, { before, page }: AdminPageQuery) {
    return this.store.transaction(async (tx) => {
      await this.authorizeRead(tx, actor);
      // 目标不存在与「目标没有任何操作」是两回事，不能都回空页：调用方无法区分。
      const target = await tx.user.findUnique({ where: { id: targetId }, select: { id: true } });
      if (!target) throw new AuthProblem('NOT_FOUND');
      const cursor = before ? await tx.adminUserAudit.findFirst({
        where: { id: before, targetId }, select: { id: true, createdAt: true },
      }) : null;
      if (before && !cursor) throw new AuthProblem('ADMIN_USER_INVALID');
      const result = await adminListPage(page, PAGE_SIZE,
        () => tx.adminUserAudit.count({ where: { targetId } }),
        window => tx.adminUserAudit.findMany({
          where: { targetId, ...(cursor ? { OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ] } : {}) },
          select: auditFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...window,
        }));
      const items = result.items;
      const actors = new Map<string, { account: string; nickname: string | null }>();
      const actorIds = [...new Set(items.map((row) => row.actorId))];
      if (actorIds.length > 0) {
        const users = await tx.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, account: true, profile: { select: { nickname: true } } },
        });
        for (const user of users) {
          actors.set(user.id, { account: user.account, nickname: user.profile?.nickname ?? null });
        }
      }
      return {
        ...result,
        items: items.map((row) => ({
          ...row,
          actorAccount: actors.get(row.actorId)?.account ?? null,
          actorNickname: actors.get(row.actorId)?.nickname ?? null,
        })),
      };
    }, page ? 'RepeatableRead' : 'ReadCommitted');
  }

  private async change(
    actor: Identity, targetId: string, key: string, operation: 'status' | 'profile',
    input: SetUserStatus | ProfilePatchDto,
  ) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeWrite(tx, actor);
      await requireAdmin(tx, actor.userId);
      const keyHash = sha256(key);
      const status = operation === 'status' ? input as SetUserStatus : null;
      const profile = operation === 'profile' ? input as ProfilePatchDto : null;
      const fields = { nickname: profile?.nickname, school: profile?.school, grade: profile?.grade };
      const digest = fingerprint(key, [targetId, operation, input.version, status?.enabled, fields]);
      const prior = await tx.adminUserAudit.findUnique({
        where: { actorId_keyHash: { actorId: actor.userId, keyHash } },
        select: { ...auditFields, fingerprint: true },
      });
      if (prior) {
        if (prior.fingerprint !== digest) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
        const { fingerprint: _fingerprint, ...receipt } = prior;
        return receipt;
      }

      // Match existing self-service lock order: user first, then sessions or profile.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${targetId} FOR UPDATE`;
      const target = await tx.user.findUnique({ where: { id: targetId }, select: publicUser });
      if (target?.role !== 'user') throw new AuthProblem('NOT_FOUND');
      let enabled: boolean | null = null;
      let announcementId: string | null = null;
      let changedFields: string | null = null;
      let version = input.version;
      if (status) {
        if (target.securityVersion !== version) throw new AuthProblem('ADMIN_USER_CONFLICT');
        enabled = status.enabled;
        if (enabled !== target.enabled) {
          if (version >= MAX_VERSION) throw new AuthProblem('ADMIN_USER_CONFLICT');
          version++;
          await tx.user.update({ where: { id: targetId }, data: { enabled, securityVersion: version } });
          if (!enabled) {
            await tx.authSession.updateMany({
              where: { userId: targetId, revokedAt: null }, data: { revokedAt: new Date() },
            });
          }
        }
      } else {
        if ((target.profile?.version ?? 0) !== version || version >= MAX_VERSION) {
          throw new AuthProblem('ADMIN_USER_CONFLICT');
        }
        changedFields = (['nickname', 'school', 'grade'] as const)
          .filter(name => fields[name] !== undefined && fields[name] !== (target.profile?.[name] ?? null))
          .join(',');
        if (!changedFields) throw new AuthProblem('ADMIN_USER_INVALID');
        version++;
        await tx.userProfile.upsert({ where: { userId: targetId },
          create: { userId: targetId, ...fields, version }, update: { ...fields, version } });
        announcementId = authId();
        await tx.announcement.create({ data: {
          id: announcementId, publisherId: actor.userId, targetId, targetAccount: target.account,
          keyHash: sha256('admin-profile:' + keyHash), fingerprint: digest,
          title: '账号资料已更新', body: '管理员已更新你的账号资料。请在个人资料中查看。',
        } });
      }
      return tx.adminUserAudit.create({ data: {
        id: authId(), actorId: actor.userId, targetId, keyHash, fingerprint: digest,
        operation, changedFields, enabled, version, announcementId,
      }, select: auditFields });
    });
  }

  setStatus(actor: Identity, targetId: string, key: string, input: SetUserStatus) {
    return this.change(actor, targetId, key, 'status', input);
  }

  editProfile(actor: Identity, targetId: string, key: string, input: ProfilePatchDto) {
    return this.change(actor, targetId, key, 'profile', input);
  }
}

@Controller('admin/users')
class AdminUsersController {
  constructor(private readonly users: AdminUsers) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query() query: SearchUsers) {
    return this.users.list(identity(req), query);
  }

  @Get(':id/audit')
  audit(@Req() req: AuthenticatedRequest, @Param() target: UserId, @Query() query: AdminPageQuery) {
    return this.users.audit(identity(req), target.id, query);
  }

  @Patch(':id/status')
  status(@Req() req: AuthenticatedRequest, @Param() target: UserId,
    @Headers('idempotency-key') key: unknown, @Body() input: SetUserStatus) {
    return this.users.setStatus(identity(req), target.id, requestKey(key), input);
  }

  @Patch(':id/profile')
  profile(@Req() req: AuthenticatedRequest, @Param() target: UserId,
    @Headers('idempotency-key') key: unknown, @Body() input: ProfilePatchDto) {
    return this.users.editProfile(identity(req), target.id, requestKey(key), input);
  }
}

@Module({ imports: [AuthModule], controllers: [AdminUsersController], providers: [AdminUsers] })
export class AdminUsersModule {}
