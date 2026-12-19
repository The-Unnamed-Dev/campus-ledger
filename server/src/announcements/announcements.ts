import { AdminPageQuery, adminListPage } from '../common/admin-page.js';
import {
  Body, Controller, Get, Header, Headers, Inject,
  Injectable, Module, NotFoundException, Post, Query, Req, Res,
} from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { requireAdmin } from '../auth/admin-role.js';
import { AuthModule } from '../auth/auth.module.js';
import { AuthProblem, unavailable } from '../auth/auth-error.js';
import { AuthStore } from '../auth/auth-store.js';
import { authId } from '../auth/auth-rate-limiter.js';
import { sha256 } from '../auth/auth-config.js';
import { requestKey } from '../auth/registration.dto.js';
import { Public, type AuthenticatedRequest } from '../auth/session.guard.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { ErrorCode } from '../common/errors/error-codes.js';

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

const marker = { id: true, publishedAt: true } as const;
const content = { ...marker, title: true, body: true } as const;
const audit = { ...content, publisherId: true, targetId: true, targetAccount: true } as const;
const newestFirst = [{ publishedAt: 'desc' }, { id: 'desc' }] as const;

function visibleTo(userId: string) {
  return { OR: [{ targetId: null }, { targetId: userId }] };
}

/** Express 响应对象中本控制器用到的最小面：只做重定向。 */
interface RedirectResponse {
  redirect(status: number, url: string): void;
}

function identity(request: AuthenticatedRequest): Identity {
  if (!request.identity) throw unavailable();
  return request.identity;
}

@Injectable()
class Announcements {
  constructor(private readonly store: AuthStore, private readonly sessions: SessionService) {}

  publish(actor: Identity, key: string, input: PublishAnnouncement) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeWrite(tx, actor);
      await requireAdmin(tx, actor.userId);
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

  list(actor: Identity, before: string | undefined, view: 'admin' | 'inbox' | 'markers', page?: string) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeRead(tx, actor);
      const admin = view === 'admin';
      if (admin) await requireAdmin(tx, actor.userId);
      const where = admin ? {} : visibleTo(actor.userId);
      const cursor = before ? await tx.announcement.findFirst({
        where: { ...where, id: before }, select: { id: true, publishedAt: true },
      }) : null;
      if (before && !cursor) throw new AuthProblem('ANNOUNCEMENT_INVALID');
      return adminListPage(page, 50, () => tx.announcement.count({ where }), window => tx.announcement.findMany({
        where: { AND: [where, cursor ? { OR: [
          { publishedAt: { lt: cursor.publishedAt } },
          { publishedAt: cursor.publishedAt, id: { lt: cursor.id } },
        ] } : {}] },
        orderBy: [...newestFirst],
        ...window,
        select: admin ? audit : view === 'inbox' ? content : marker,
      }));
    }, page ? 'RepeatableRead' : 'ReadCommitted');
  }
}

@Controller()
class AnnouncementController {
  constructor(
    private readonly announcements: Announcements,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * 管理端入口。
   *
   * 管理界面是独立前端（ADR-03），server 不再返回任何管理页 HTML：
   * 配置了 ADMIN_CONSOLE_URL 就跳过去，没配置就是「本环境没有部署管理端」。
   *
   * 为什么未配置时返回 404 而不是 302 到 `/`：跳到站点根路径会让运维以为
   * 管理端在别处，也把「未部署」伪装成「入口坏了」。404 的语义是准确的。
   */
  @Public()
  @Get('admin')
  page(@Res() response: RedirectResponse): void {
    const target = this.config.adminConsoleUrl;
    if (target === undefined) {
      throw new NotFoundException({
        code: ErrorCode.ADMIN_CONSOLE_UNAVAILABLE,
        message: '管理端未在本环境部署',
      });
    }
    // 302 而非 301：入口地址可能随部署调整，永久缓存会让旧地址长期生效。
    response.redirect(302, target);
  }

  @Post('admin/announcements')
  publish(@Req() req: AuthenticatedRequest, @Headers('idempotency-key') key: unknown, @Body() input: PublishAnnouncement) {
    return this.announcements.publish(identity(req), requestKey(key), input);
  }

  @Get('admin/announcements')
  history(@Req() req: AuthenticatedRequest, @Query() query: AdminPageQuery) {
    return this.announcements.list(identity(req), query.before, 'admin', query.page);
  }

  @Get('announcements')
  @Header('Cache-Control', 'no-store')
  inbox(@Req() req: AuthenticatedRequest, @Query() query: AnnouncementPage) {
    return this.announcements.list(identity(req), query.before, 'inbox');
  }

  @Get('announcements/markers')
  @Header('Cache-Control', 'no-store')
  markers(@Req() req: AuthenticatedRequest, @Query() query: AnnouncementPage) {
    return this.announcements.list(identity(req), query.before, 'markers');
  }
}

@Module({ imports: [AuthModule], controllers: [AnnouncementController], providers: [Announcements] })
export class AnnouncementsModule {}
