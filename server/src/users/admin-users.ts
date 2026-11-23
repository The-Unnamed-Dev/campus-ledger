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
import { SessionService, type Identity } from '../auth/session.service.js';
import { ProfilePatchDto } from './profile.dto.js';

class SearchUsers {
  @IsOptional() @Matches(/^[a-z][a-z0-9_]{0,31}$/)
  account?: string;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true })
  from?: string;

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true })
  to?: string;

  @IsOptional() @Matches(/^[a-f0-9]{32}$/)
  before?: string;
}

class UserId {
  @Matches(/^[a-f0-9]{32}$/)
  id!: string;
}

class SetUserStatus {
  @IsBoolean()
  enabled!: boolean;

  @IsInt() @Min(0) @Max(2147483646)
  version!: number;
}

const publicUser = {
  id: true, account: true, createdAt: true, enabled: true, securityVersion: true,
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

@Injectable()
export class AdminUsers {
  constructor(private readonly store: AuthStore, private readonly sessions: SessionService) {}

  private async authorizeRead(tx: AuthTransaction, actor: Identity) {
    await this.sessions.authorizeRead(tx, actor);
    await requireAdmin(tx, actor.userId);
  }

  list(actor: Identity, query: SearchUsers) {
    return this.store.transaction(async tx => {
      await this.authorizeRead(tx, actor);
      const start = query.from ? new Date(query.from) : undefined;
      const end = query.to ? new Date(query.to) : undefined;
      if ((start && start.getUTCFullYear() < 1000) || (end && end.getUTCFullYear() < 1000) ||
        (start && end && start >= end)) throw new AuthProblem('ADMIN_USER_INVALID');
      const match = { role: 'user', account: query.account ? { startsWith: query.account } : undefined,
        createdAt: { gte: start, lt: end } };
      const cursor = query.before ? await tx.user.findFirst({
        where: { ...match, id: query.before }, select: { id: true, createdAt: true },
      }) : null;
      if (query.before && !cursor) throw new AuthProblem('ADMIN_USER_INVALID');
      const rows = await tx.user.findMany({
        where: { ...match, ...(cursor ? { OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ] } : {}) },
        select: publicUser, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 31,
      });
      const items = rows.slice(0, 30);
      return { items, nextBefore: rows.length > 30 ? items.at(-1)!.id : null };
    });
  }

  audit(actor: Identity, targetId: string) {
    return this.store.transaction(async tx => {
      await this.authorizeRead(tx, actor);
      return tx.adminUserAudit.findMany({ where: { targetId }, select: auditFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 30 });
    });
  }

  private async change(
    actor: Identity, targetId: string, key: string, operation: 'status' | 'profile',
    input: SetUserStatus | ProfilePatchDto,
  ) {
    return this.store.transaction(async tx => {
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
      const target = await tx.user.findUnique({ where: { id: targetId }, select: publicUserWithRole });
      if (target?.role !== 'user') throw new AuthProblem('NOT_FOUND');
      let enabled: boolean | null = null;
      let announcementId: string | null = null;
      let changedFields: string | null = null;
      let version = input.version;
      if (status) {
        if (target.securityVersion !== version) throw new AuthProblem('ADMIN_USER_CONFLICT');
        enabled = status.enabled;
        if (enabled !== target.enabled) {
          if (version >= 2147483646) throw new AuthProblem('ADMIN_USER_CONFLICT');
          version++;
          await tx.user.update({ where: { id: targetId }, data: { enabled, securityVersion: version } });
          if (!enabled) {
            await tx.authSession.updateMany({
              where: { userId: targetId, revokedAt: null }, data: { revokedAt: new Date() },
            });
          }
        }
      } else {
        if ((target.profile?.version ?? 0) !== version || version >= 2147483646) {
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

const publicUserWithRole = { ...publicUser, role: true } as const;

@Controller('admin/users')
class AdminUsersController {
  constructor(private readonly users: AdminUsers) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query() query: SearchUsers) {
    return this.users.list(identity(req), query);
  }

  @Get(':id/audit')
  audit(@Req() req: AuthenticatedRequest, @Param() target: UserId) {
    return this.users.audit(identity(req), target.id);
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
