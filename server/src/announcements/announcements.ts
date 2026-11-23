import {
  Body, Controller, Get, Header, Headers,
  Injectable, Module, Post, Query, Req, Res,
} from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { AuthModule } from '../auth/auth.module.js';
import { AuthProblem, unavailable } from '../auth/auth-error.js';
import { AuthStore, type AuthTransaction } from '../auth/auth-store.js';
import { authId } from '../auth/auth-rate-limiter.js';
import { sha256 } from '../auth/auth-config.js';
import { requestKey } from '../auth/registration.dto.js';
import { Public, type AuthenticatedRequest } from '../auth/session.guard.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { adminPage, adminPageCsp } from './admin-page.js';

class PublishAnnouncement {
  @IsIn(['all', 'account'])
  audience!: 'all' | 'account';

  @IsOptional()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body!: string;
}

class AnnouncementPage {
  @IsOptional()
  @Matches(/^[a-f0-9]{32}$/)
  before?: string;
}

const content = { id: true, title: true, body: true, publishedAt: true } as const;
const audit = { ...content, publisherId: true, targetId: true, targetAccount: true } as const;

function identity(request: AuthenticatedRequest): Identity {
  if (!request.identity) throw unavailable();
  return request.identity;
}

@Injectable()
class Announcements {
  constructor(private readonly store: AuthStore, private readonly sessions: SessionService) {}

  private async requireAdmin(tx: AuthTransaction, actor: Identity): Promise<void> {
    const user = await tx.user.findUnique({ where: { id: actor.userId }, select: { role: true } });
    if (user?.role !== 'admin') throw new AuthProblem('ADMIN_REQUIRED');
  }

  publish(actor: Identity, key: string, input: PublishAnnouncement) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeWrite(tx, actor);
      await this.requireAdmin(tx, actor);
      const { audience } = input;
      const account = input.account ?? null;
      const title = input.title.trim();
      const body = input.body.trim();
      if (!title || !body || (audience === 'account') !== (account !== null)) {
        throw new AuthProblem('ANNOUNCEMENT_INVALID');
      }
      const keyHash = sha256(key);
      const fingerprint = sha256(JSON.stringify([audience, account, title, body]));
      const prior = await tx.announcement.findUnique({
        where: { publisherId_keyHash: { publisherId: actor.userId, keyHash } },
        select: { ...audit, fingerprint: true },
      });
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
        return { id: prior.id, title: prior.title, body: prior.body, publishedAt: prior.publishedAt,
          publisherId: prior.publisherId, targetId: prior.targetId, targetAccount: prior.targetAccount };
      }
      const target = account === null ? null : await tx.user.findUnique({
        where: { account }, select: { id: true },
      });
      if (account !== null && !target) throw new AuthProblem('ANNOUNCEMENT_INVALID');
      return tx.announcement.create({
        data: { id: authId(), publisherId: actor.userId, keyHash, fingerprint, targetId: target?.id ?? null,
          targetAccount: account, title, body },
        select: audit,
      });
    });
  }

  list(actor: Identity, before: string | undefined, admin: boolean) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeRead(tx, actor);
      if (admin) await this.requireAdmin(tx, actor);
      const where = admin ? {} : { OR: [{ targetId: null }, { targetId: actor.userId }] };
      const cursor = before ? await tx.announcement.findFirst({
        where: { ...where, id: before }, select: { id: true, publishedAt: true },
      }) : null;
      if (before && !cursor) throw new AuthProblem('ANNOUNCEMENT_INVALID');
      const rows = await tx.announcement.findMany({
        where: { AND: [where, cursor ? { OR: [
          { publishedAt: { lt: cursor.publishedAt } },
          { publishedAt: cursor.publishedAt, id: { lt: cursor.id } },
        ] } : {}] },
        orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
        take: 51,
        select: admin ? audit : content,
      });
      const items = rows.slice(0, 50);
      return { items, nextBefore: rows.length > 50 ? items.at(-1)!.id : null };
    });
  }
}

@Controller()
class AnnouncementController {
  constructor(private readonly announcements: Announcements) {}

  @Public()
  @Get('admin')
  @Header('Content-Security-Policy', adminPageCsp)
  page(@Res() response: { type(value: string): { send(value: string): void } }) {
    response.type('html').send(adminPage);
  }

  @Post('admin/announcements')
  publish(@Req() req: AuthenticatedRequest, @Headers('idempotency-key') key: unknown, @Body() input: PublishAnnouncement) {
    return this.announcements.publish(identity(req), requestKey(key), input);
  }

  @Get('admin/announcements')
  history(@Req() req: AuthenticatedRequest, @Query() query: AnnouncementPage) {
    return this.announcements.list(identity(req), query.before, true);
  }

  @Get('announcements')
  inbox(@Req() req: AuthenticatedRequest, @Query() query: AnnouncementPage) {
    return this.announcements.list(identity(req), query.before, false);
  }
}

@Module({ imports: [AuthModule], controllers: [AnnouncementController], providers: [Announcements] })
export class AnnouncementsModule {}
