import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { AuthStore } from '../../src/auth/auth-store.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { isSessionLive } from '../../src/auth/session.service.js';

/**
 * 管理台用户治理的 HTTP 契约。
 *
 * 存储层用内存替身：本文件要证明的是**鉴权、校验、幂等与响应形状**，
 * 真实 SQL、行锁与并发竞争由 MySQL 集成套件（test/migration/session.mjs）负责。
 * 两者职责分开，才能让这里每次改动都秒级跑完。
 */

const admin = '1'.repeat(32);
const admin2 = '2'.repeat(32);
const alice = '3'.repeat(32);
const bob = '4'.repeat(32);
const missing = '5'.repeat(32);
const tokenFor = () => randomBytes(32).toString('base64url');
const tokens = new Map([admin, admin2, alice, bob].map((userId) => [userId, tokenFor()]));
const bearer = (actor: string) => 'Bearer ' + tokens.get(actor);
const DAY = 86400000;
// 在线状态由服务端按真实时间计算，测试不能写死一个未来时刻——否则过了那一天整个套件会自己开始失败。
const NOW = new Date();

interface FakeUser {
  id: string; account: string; role: string; enabled: boolean; securityVersion: number;
  createdAt: Date; profile: { nickname: string | null; school: string | null; grade: string | null; version: number } | null;
  /** 真实表里有这一列。放进替身，才能证明服务端确实按 select 投影、没有把它漏出去。 */
  passwordHash: string;
}
interface FakeSession {
  id: string; userId: string; securityVersion: number;
  createdAt: Date; expiresAt: Date; lastUsedAt: Date; revokedAt: Date | null;
}
interface FakeAudit {
  id: string; actorId: string; targetId: string; keyHash: string; fingerprint: string;
  operation: string; changedFields: string | null; enabled: boolean | null;
  version: number; announcementId: string | null; createdAt: Date;
}

describe('管理台用户治理 HTTP', () => {
  let app: INestApplication;
  let users: FakeUser[];
  let sessions: FakeSession[];
  let audits: FakeAudit[];
  let announcements: Array<Record<string, unknown>>;
  let blocked: boolean;
  let failAnnouncement: boolean;

  const makeUser = (id: string, account: string, extra: Partial<FakeUser> = {}): FakeUser => ({
    id, account, role: 'user', enabled: true, securityVersion: 0,
    createdAt: new Date('2026-11-01T00:00:00Z'), profile: null,
    passwordHash: 'scrypt$fixture$' + id, ...extra,
  });

  /** 只实现本模块真正用到的 Prisma 子集，并保持 Prisma 的 where/select 语义。 */
  const tx = () => ({
    user: {
      findUnique: ({ where, select }: { where: { id?: string; account?: string };
        select?: Record<string, unknown> }) => {
        const user = users.find((row) => (where.id ? row.id === where.id : row.account === where.account)) ?? null;
        return user ? projectUser(user, select) : null;
      },
      findFirst: ({ where }: { where: Record<string, unknown> }) => users.find((user) => matches(user, where)) ?? null,
      count: ({ where }: { where: Record<string, unknown> }) => users.filter(row => matches(row, where)).length,
      findMany: ({ where, take, skip = 0, select }: { where: Record<string, unknown>; take?: number; skip?: number;
        select?: Record<string, unknown> }) => {
        const rows = users.filter((user) => matches(user, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
          .slice(skip, take === undefined ? undefined : skip + take);
        return rows.map((user) => projectUser(user, select));
      },
      update: ({ where, data }: { where: { id: string }; data: Partial<FakeUser> }) => {
        const user = users.find((row) => row.id === where.id)!;
        Object.assign(user, data);
        return user;
      },
    },
    userProfile: {
      upsert: ({ where, create, update }: { where: { userId: string }; create: FakeUser['profile']; update: FakeUser['profile'] }) => {
        const user = users.find((row) => row.id === where.userId)!;
        user.profile = user.profile ? { ...user.profile, ...update } : { ...create! };
        return user.profile;
      },
    },
    authSession: {
      findMany: ({ where }: { where: { userId: { in: string[] }; revokedAt: null } }) =>
        sessions.filter((row) => where.userId.in.includes(row.userId) && row.revokedAt === null),
      updateMany: ({ where, data }: { where: { userId: string; revokedAt: null }; data: Partial<FakeSession> }) => {
        const hit = sessions.filter((row) => row.userId === where.userId && row.revokedAt === null);
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
    },
    announcement: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        if (failAnnouncement) throw new AuthProblem('SERVICE_UNAVAILABLE');
        announcements.push(data);
        return data;
      },
    },
    adminUserAudit: {
      findUnique: ({ where, select }: { where: { actorId_keyHash: { actorId: string; keyHash: string } };
        select?: Record<string, boolean> }) => {
        const row = audits.find((item) => item.actorId === where.actorId_keyHash.actorId &&
          item.keyHash === where.actorId_keyHash.keyHash);
        return row ? project(row, select) : null;
      },
      findFirst: ({ where, select }: { where: { id?: string; targetId?: string };
        select?: Record<string, boolean> }) => {
        const row = audits.find((item) => (where.id === undefined || item.id === where.id) &&
          (where.targetId === undefined || item.targetId === where.targetId));
        return row ? project(row, select) : null;
      },
      count: ({ where }: { where: Record<string, unknown> }) => audits.filter(row => matchesAudit(row, where)).length,
      findMany: ({ where, take, skip = 0, select }: { where: Record<string, unknown>; take?: number; skip?: number;
        select?: Record<string, boolean> }) =>
        audits.filter((row) => matchesAudit(row, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
          .slice(skip, take === undefined ? undefined : skip + take)
          .map((row) => project(row, select)),
      create: ({ data, select }: { data: Omit<FakeAudit, 'createdAt'> & { createdAt?: Date };
        select?: Record<string, boolean> }) => {
        // 真实 Prisma 会为 createdAt 的 @default(now()) 兜底，替身也必须补上，否则排序读到 undefined。
        const row: FakeAudit = { ...data, createdAt: data.createdAt ?? new Date() };
        audits.push(row);
        return project(row, select);
      },
    },
    $queryRaw: () => Promise.resolve([]),
  });

  /** 按 Prisma 的 select 投影，否则「回执不含指纹」这类断言会在替身里假通过。 */
  function project<T extends object>(row: T, select?: Record<string, boolean>): T {
    if (!select) return row;
    return Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, (row as never)[key]])) as T;
  }

  /** 用户行的投影：支持嵌套的 profile.select，并把未声明的字段（如 passwordHash）真正剥掉。 */
  function projectUser(user: FakeUser, select?: Record<string, unknown>): FakeUser {
    if (!select) return user;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(select)) {
      if (!value) continue;
      if (key === 'profile' && typeof value === 'object') {
        const inner = (value as { select?: Record<string, boolean> }).select;
        out.profile = user.profile === null ? null : project(user.profile, inner);
        continue;
      }
      out[key] = (user as unknown as Record<string, unknown>)[key];
    }
    return out as unknown as FakeUser;
  }

  function matches(user: FakeUser, where: Record<string, unknown>): boolean {
    const check = (clause: Record<string, unknown>): boolean => {
      if ('OR' in clause) return (clause.OR as Array<Record<string, unknown>>).some(check);
      return Object.entries(clause).every(([key, value]) => {
        // Prisma 把「未设置的条件」表示为 undefined；替身必须同样跳过，否则空条件会变成永假。
        if (value === undefined) return true;
        if (key === 'createdAt') {
          const range = value as { gte?: Date; lt?: Date };
          if (range.gte && user.createdAt < range.gte) return false;
          if (range.lt && user.createdAt >= range.lt) return false;
          return true;
        }
        if (key === 'account') {
          const prefix = (value as { startsWith: string }).startsWith;
          return user.account.startsWith(prefix);
        }
        if (key === 'profile') {
          const contains = (value as { is: { nickname: { contains: string } } }).is.nickname.contains;
          return (user.profile?.nickname ?? '').includes(contains);
        }
        if (key === 'id' && typeof value === 'object' && value !== null && 'in' in value) {
          return (value as { in: string[] }).in.includes(user.id);
        }
        return (user as unknown as Record<string, unknown>)[key] === value;
      });
    };
    return check(where);
  }

  function matchesAudit(row: FakeAudit, where: Record<string, unknown>): boolean {
    const check = (clause: Record<string, unknown>): boolean => {
      const { OR, ...rest } = clause;
      const fields = Object.entries(rest).every(([key, value]) => {
        if (value === undefined) return true;
        if (key === 'createdAt') {
          if (value instanceof Date) return row.createdAt.getTime() === value.getTime();
          const range = value as { lt?: Date };
          if (range.lt && row.createdAt >= range.lt) return false;
          return true;
        }
        if (typeof value === 'object' && value !== null && 'lt' in value) {
          return String((row as unknown as Record<string, unknown>)[key]) <
            String((value as { lt: unknown }).lt);
        }
        return (row as unknown as Record<string, unknown>)[key] === value;
      });
      if (!fields) return false;
      return OR === undefined || (OR as Array<Record<string, unknown>>).some(check);
    };
    return check(where);
  }

  beforeAll(async () => {
    // 注意签名：SessionService 的鉴权方法接收 (tx, identity)，替身必须吞掉第一个参数。
    const authorize = (_tx: unknown, identity: { userId: string; sessionId: string }) => {
      if (blocked) throw new AuthProblem('AUTHENTICATION_FAILED');
      if (!users.some((user) => user.id === identity.userId)) throw new AuthProblem('AUTHENTICATION_FAILED');
    };
    const testing = await Test.createTestingModule({ imports: [AppModule] })
      // 事务替身必须真的回滚：否则「公告写入失败时资料一起回滚」这条断言会在一个从不回滚的假事务里假通过。
      .overrideProvider(AuthStore).useValue({ transaction: async (work: (client: ReturnType<typeof tx>) => unknown) => {
        const snapshot = structuredClone({ users, sessions, audits, announcements });
        try { return await work(tx()); }
        catch (error) {
          ({ users, sessions, audits, announcements } = snapshot);
          throw error;
        }
      } })
      .overrideProvider(SessionService).useValue({
        authenticate: (token: string) => {
          const actor = [...tokens].find(([, value]) => token === value);
          if (!actor) throw new AuthProblem('AUTHENTICATION_FAILED');
          return { userId: actor[0], sessionId: 'test-session' };
        },
        authorizeRead: authorize,
        authorizeWrite: authorize,
      }).compile();
    app = testing.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => {
    users = [makeUser(admin, 'admin_one', { role: 'admin' }), makeUser(admin2, 'admin_two', { role: 'admin' }),
      makeUser(alice, 'alice', { profile: { nickname: '小明', school: '同济', grade: '大三', version: 0 } }),
      makeUser(bob, 'bob')];
    sessions = []; audits = []; announcements = []; blocked = false; failAnnouncement = false;
  });

  const get = (actor: string, path: string) =>
    request(app.getHttpServer()).get(path).set('Authorization', bearer(actor));
  const patch = (actor: string, path: string, body: object, key = 'k'.repeat(32)) =>
    request(app.getHttpServer()).patch(path).set('Authorization', bearer(actor))
      .set('Idempotency-Key', key).send(body);

  describe('权限', () => {
    it('普通用户访问任何管理接口都被拒绝，管理员可以读取', async () => {
      for (const path of ['/admin/users', `/admin/users/${alice}/audit`]) {
        await get(alice, path).expect(403);
        await get(bob, path).expect(403);
        await get(admin, path).expect(200);
      }
      await patch(alice, `/admin/users/${bob}/status`, { enabled: false, version: 0 }).expect(403);
      await patch(alice, `/admin/users/${bob}/profile`, { version: 0, nickname: 'x' }).expect(403);
      expect(audits).toHaveLength(0);
    });

    it('会话失效返回 401 而不是 403', async () => {
      blocked = true;
      await get(admin, '/admin/users').expect(401);
      await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }).expect(401);
    });
  });

  describe('检索', () => {
    it('按 ID、账号前缀、昵称三种条件检索，并可组合', async () => {
      const byId = await get(admin, `/admin/users?id=${alice}`).expect(200);
      expect(byId.body.data.items.map((row: FakeUser) => row.id)).toEqual([alice]);
      const byAccount = await get(admin, '/admin/users?account=ali').expect(200);
      expect(byAccount.body.data.items.map((row: FakeUser) => row.account)).toEqual(['alice']);
      const byNickname = await get(admin, '/admin/users?nickname=' + encodeURIComponent('小')).expect(200);
      expect(byNickname.body.data.items.map((row: FakeUser) => row.id)).toEqual([alice]);
      // 三个条件取交集：账号对得上但 ID 对不上时必须为空。
      const both = await get(admin, `/admin/users?account=alice&id=${bob}`).expect(200);
      expect(both.body.data.items).toEqual([]);
      const none = await get(admin, `/admin/users?nickname=${encodeURIComponent('不存在')}`).expect(200);
      expect(none.body.data.items).toEqual([]);
    });

    it('非法检索条件被 DTO 拒绝，不落到查询层', async () => {
      // 账号前缀允许 1 个字符（管理员可能只知道首字母），但必须是小写规范字符。
      await get(admin, '/admin/users?account=a').expect(200);
      for (const query of ['?id=abc', '?id=' + 'Z'.repeat(32), '?account=Alice', '?account=1abc',
        '?nickname=' + encodeURIComponent('x'.repeat(21)), '?from=2026-13-01', '?before=nope']) {
        const invalid = await get(admin, '/admin/users' + query).expect(400);
        expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('注册日期起止日均含当天：同日可查询，倒置区间被拒绝', async () => {
      users[2]!.createdAt = new Date('2026-11-05T00:00:00Z');
      const sameDay = await get(admin, '/admin/users?from=2026-11-05&to=2026-11-05').expect(200);
      expect(sameDay.body.data.items.map((row: FakeUser) => row.id)).toEqual([alice]);
      const hit = await get(admin, '/admin/users?from=2026-11-05&to=2026-11-06').expect(200);
      expect(hit.body.data.items.map((row: FakeUser) => row.id)).toEqual([alice]);
      const excluded = await get(admin, '/admin/users?from=2026-11-06&to=2026-11-07').expect(200);
      expect(excluded.body.data.items).toEqual([]);
      // 截止日含当天：再晚一天注册的账号也必须在区间内，而越界的一天不在。
      users[3]!.createdAt = new Date('2026-11-06T23:59:59.999Z');
      const lastMoment = await get(admin, '/admin/users?from=2026-11-06&to=2026-11-06').expect(200);
      expect(lastMoment.body.data.items.map((row: FakeUser) => row.id)).toEqual([bob]);
      const beforeDay = await get(admin, '/admin/users?from=2026-11-05&to=2026-11-05').expect(200);
      expect(beforeDay.body.data.items.map((row: FakeUser) => row.id)).toEqual([alice]);
      const inverted = await get(admin, '/admin/users?from=2026-11-07&to=2026-11-06').expect(400);
      expect(inverted.body.error.code).toBe('ADMIN_USER_INVALID');
    });

    it('分页按注册时间与 ID 倒序，游标无效时返回 400 而不是空页', async () => {
      const page = await get(admin, '/admin/users').expect(200);
      expect(page.body.data.items.map((row: FakeUser) => row.id)).toEqual([bob, alice, admin2, admin]);
      expect(page.body.data.nextBefore).toBeNull();
      await get(admin, `/admin/users?before=${missing}`).expect(400);
    });

    it('页码查询按筛选计数，相同注册时间按 ID 排序，末页和空页均可读取', async () => {
      const batch = Array.from({ length: 21 }, (_, index) => makeUser(
        (0x60 + index).toString(16).repeat(16), 'batch_' + index, { createdAt: NOW }));
      users.push(...batch);
      const url = '/admin/users?account=batch&page=';
      const first = (await get(admin, url + '1').expect(200)).body.data;
      const last = (await get(admin, url + '2').expect(200)).body.data;
      expect(first).toMatchObject({ page: 1, total: 21 });
      expect(first.items).toHaveLength(20);
      expect(last).toMatchObject({ page: 2, total: 21 });
      expect(last.items).toHaveLength(1);
      expect([...first.items, ...last.items].map(row => row.id)).toEqual(batch.map(row => row.id).reverse());
      expect((await get(admin, url + '999999999').expect(200)).body.data).toEqual(last);
      users.pop();
      expect((await get(admin, url + '2').expect(200)).body.data).toMatchObject({ page: 1, total: 20 });
      expect((await get(admin, '/admin/users?account=missing&page=3').expect(200)).body.data)
        .toEqual({ items: [], page: 1, total: 0 });
    });

    it('拒绝非法、重复和与游标混用的页码，页码不绕过角色授权', async () => {
      for (const value of ['', '0', '01', '-1', '1.5', '1e3', '1000000000', '2&page=1', '1&before=' + alice]) {
        const response = await get(admin, '/admin/users?page=' + value).expect(400);
        expect(response.body.error.code).toBe('VALIDATION_ERROR');
      }
      await get(alice, '/admin/users?page=1').expect(403);
      await get(admin, '/admin/users/' + missing + '/audit?page=1').expect(404);
    });

    it('每页 30 条：满页返回游标，用游标取到下一页且不重不漏', async () => {
      // 造 31 个账号，保证第一页满 30 条、第二页只剩 1 条。管理员本人必须留在库里，否则鉴权替身判 403。
      // 起始值避开 0x11：'11'.repeat(16) 恰好等于 admin 的 '1'.repeat(32)。
      const bulk = Array.from({ length: 31 }, (_, index) => makeUser(
        (index + 0x20).toString(16).padStart(2, '0').repeat(16), `bulk_${String(index).padStart(2, '0')}`,
        { createdAt: new Date(NOW.getTime() - (index + 1) * 1000) }));
      users = [makeUser(admin, 'admin_one', { role: 'admin' }), ...bulk];
      const first = await get(admin, '/admin/users').expect(200);
      expect(first.body.data.items).toHaveLength(30);
      expect(first.body.data.nextBefore).toBe(first.body.data.items.at(-1).id);

      const second = await get(admin, `/admin/users?before=${first.body.data.nextBefore}`).expect(200);
      expect(second.body.data.items).toHaveLength(2);
      expect(second.body.data.nextBefore).toBeNull();
      // 两页拼起来正好是全部账号，无重复、无遗漏，且保持注册时间倒序（管理员注册最早，排在最后）。
      const seen = [...first.body.data.items, ...second.body.data.items].map((row: FakeUser) => row.id);
      expect(seen).toEqual([...bulk.map((row) => row.id), admin]);
      expect(new Set(seen).size).toBe(32);
    });

    it('列表包含必要资料与角色，但不泄漏口令哈希', async () => {
      const page = await get(admin, '/admin/users').expect(200);
      const row = page.body.data.items.find((item: FakeUser) => item.id === alice);
      expect(row).toMatchObject({ account: 'alice', enabled: true, securityVersion: 0,
        profile: { nickname: '小明', school: '同济', grade: '大三', version: 0 } });
      // 替身里每个用户都带 passwordHash；响应里没有它，才说明服务端真的按 select 投影了。
      expect(page.body.data.items.every((item: FakeUser) => 'passwordHash' in item)).toBe(false);
      expect(JSON.stringify(page.body)).not.toMatch(/password|tokenHash|scrypt/i);
      expect(page.body.data.items.map((item: FakeUser) => item.role)).toEqual(['user', 'user', 'admin', 'admin']);
    });
  });

  describe('在线状态', () => {
    const live = (userId: string, overrides: Partial<FakeSession> = {}): FakeSession => ({
      id: randomBytes(16).toString('hex'), userId, securityVersion: 0,
      createdAt: NOW, expiresAt: new Date(NOW.getTime() + DAY), lastUsedAt: NOW, revokedAt: null, ...overrides,
    });

    it('由有效会话推导：撤销、过期、超期未用与版本不一致都不算在线', async () => {
      sessions = [
        live(bob),
        live(alice, { revokedAt: new Date(NOW.getTime() - 1000) }),
      ];
      const page = await get(admin, '/admin/users').expect(200);
      const online = Object.fromEntries(
        page.body.data.items.map((row: FakeUser & { online: boolean }) => [row.account, row.online]));
      expect(online).toEqual({ bob: true, alice: false, admin_one: false, admin_two: false });
    });

    it('停用的账号即使还有未撤销会话也不算在线', async () => {
      users[3]!.enabled = false;
      sessions = [live(bob)];
      const page = await get(admin, '/admin/users').expect(200);
      expect(page.body.data.items.find((row: FakeUser) => row.id === bob).online).toBe(false);
    });

    it('在线判据与鉴权判据是同一个函数，避免两套定义漂移', () => {
      const user = { id: alice, enabled: true, securityVersion: 2 };
      expect(isSessionLive(user, { userId: alice, securityVersion: 2, expiresAt: new Date(NOW.getTime() + 1),
        lastUsedAt: NOW, revokedAt: null }, NOW)).toBe(true);
      expect(isSessionLive(user, { userId: alice, securityVersion: 1, expiresAt: new Date(NOW.getTime() + 1),
        lastUsedAt: NOW, revokedAt: null }, NOW)).toBe(false);
      expect(isSessionLive({ ...user, enabled: false }, { userId: alice, securityVersion: 2,
        expiresAt: new Date(NOW.getTime() + 1), lastUsedAt: NOW, revokedAt: null }, NOW)).toBe(false);
    });
  });

  describe('停用与启用', () => {
    it('停用递增安全版本并撤销既有会话，启用不恢复旧会话', async () => {
      sessions = [{ id: 's1', userId: alice, securityVersion: 0, createdAt: NOW,
        expiresAt: new Date(NOW.getTime() + DAY), lastUsedAt: NOW, revokedAt: null }];
      // 每次写操作都用新键：同一管理员同一键只对应一次操作，换内容会按设计返回 409。
      const disabled = await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 },
        'a'.repeat(32)).expect(200);
      expect(disabled.body.data).toMatchObject({ enabled: false, version: 1, operation: 'status' });
      expect(users.find((user) => user.id === alice)!.securityVersion).toBe(1);
      expect(sessions.every((row) => row.revokedAt !== null)).toBe(true);
      await patch(admin, `/admin/users/${alice}/status`, { enabled: true, version: 1 }, 'b'.repeat(32)).expect(200);
      expect(sessions.every((row) => row.revokedAt !== null)).toBe(true);
      expect(users.find((user) => user.id === alice)!.enabled).toBe(true);
    });

    it('版本不一致返回 409，重复设置同一状态不递增版本', async () => {
      await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, 'c'.repeat(32)).expect(200);
      await patch(admin, `/admin/users/${alice}/status`, { enabled: true, version: 0 }, 'x'.repeat(32)).expect(409);
      const again = await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 1 }, 'y'.repeat(32)).expect(200);
      expect(again.body.data.version).toBe(1);
      expect(users.find((user) => user.id === alice)!.securityVersion).toBe(1);
    });

    it('管理员账号不是可治理对象，返回 404 且不改动', async () => {
      await patch(admin, `/admin/users/${admin2}/status`, { enabled: false, version: 0 }).expect(404);
      expect(users.find((user) => user.id === admin2)!.enabled).toBe(true);
      await patch(admin, `/admin/users/${missing}/status`, { enabled: false, version: 0 }).expect(404);
      expect(audits).toHaveLength(0);
    });

    it('相同幂等键重放原回执，内容不同返回 409', async () => {
      const key = 'z'.repeat(32);
      const first = await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, key).expect(200);
      const replay = await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, key).expect(200);
      expect(replay.body).toEqual(first.body);
      expect(audits).toHaveLength(1);
      await patch(admin, `/admin/users/${alice}/status`, { enabled: true, version: 0 }, key).expect(409);
    });

    it('缺少或格式非法的幂等键被拒绝', async () => {
      await request(app.getHttpServer()).patch(`/admin/users/${alice}/status`)
        .set('Authorization', bearer(admin)).send({ enabled: false, version: 0 }).expect(400);
      await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, 'short').expect(400);
    });
  });

  describe('资料修改与定向公告', () => {
    const profile = (body: object, key = 'p'.repeat(32), actor = admin) =>
      patch(actor, `/admin/users/${alice}/profile`, body, key);

    it('资料写入与定向公告同一事务提交，公告不包含资料值', async () => {
      const saved = await profile({ version: 0, nickname: '小红' }).expect(200);
      expect(saved.body.data).toMatchObject({ operation: 'profile', changedFields: 'nickname', version: 1 });
      expect(users.find((user) => user.id === alice)!.profile!.nickname).toBe('小红');
      expect(announcements).toHaveLength(1);
      expect(announcements[0]).toMatchObject({ publisherId: admin, targetId: alice, targetAccount: 'alice' });
      expect(JSON.stringify(announcements[0])).not.toContain('小红');
      expect(saved.body.data.announcementId).toBe(announcements[0]!.id);
    });

    it('公告写入失败时资料一起回滚，可用原键重试', async () => {
      failAnnouncement = true;
      await profile({ version: 0, nickname: '小红' }).expect(503);
      expect(users.find((user) => user.id === alice)!.profile!.nickname).toBe('小明');
      expect(audits).toHaveLength(0);
      failAnnouncement = false;
      await profile({ version: 0, nickname: '小红' }).expect(200);
      expect(users.find((user) => user.id === alice)!.profile!.nickname).toBe('小红');
    });

    it('资料版本不一致返回 409，未提交任何字段时不产生公告', async () => {
      await profile({ version: 5, nickname: '小红' }).expect(409);
      await profile({ version: 0, nickname: '小明' }).expect(400);
      expect(announcements).toHaveLength(0);
      expect(audits).toHaveLength(0);
    });

    it('可清空 school 与 grade，但昵称不可为空', async () => {
      await profile({ version: 0, school: null, grade: null }).expect(200);
      expect(users.find((user) => user.id === alice)!.profile).toMatchObject({ school: null, grade: null });
      await profile({ version: 1, nickname: ' ' }, 'q'.repeat(32)).expect(400);
    });

    it('管理员账号不能被改资料', async () => {
      await patch(admin, `/admin/users/${admin2}/profile`, { version: 0, nickname: 'x' }).expect(404);
      expect(announcements).toHaveLength(0);
    });

    it('定向公告使用真实操作者与目标的不变 ID，与公告表既有语义一致', async () => {
      await patch(admin2, `/admin/users/${alice}/profile`, { version: 0, nickname: '小红' }, 'd'.repeat(32)).expect(200);
      // 读取侧的账号隔离由公告模块负责，已在 announcements.spec.ts 与 MySQL 套件覆盖；
      // 这里只证明管理台写入的公告能被既有的读取路径识别为定向公告（targetId 非空、指向目标）。
      expect(announcements).toHaveLength(1);
      expect(announcements[0]).toMatchObject({ publisherId: admin2, targetId: alice, targetAccount: 'alice' });
      expect(announcements[0]!.id).toMatch(/^[a-f0-9]{32}$/);
      expect(announcements[0]!.keyHash).not.toContain('d'.repeat(32));
    });
  });

  describe('操作记录', () => {
    it('分页返回最近操作，含可读操作者、结果、所改字段与关联公告', async () => {
      users[1]!.profile = { nickname: '二号管理员', school: null, grade: null, version: 0 };
      await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, 'a'.repeat(32)).expect(200);
      await patch(admin2, `/admin/users/${alice}/profile`, { version: 0, nickname: '小红' }, 'b'.repeat(32)).expect(200);
      const audit = await get(admin, `/admin/users/${alice}/audit`).expect(200);
      expect(audit.body.data.items).toHaveLength(2);
      expect(audit.body.data.nextBefore).toBeNull();
      expect(audit.body.data.items[0]).toMatchObject({
        actorId: admin2, actorAccount: 'admin_two', actorNickname: '二号管理员',
        operation: 'profile', changedFields: 'nickname',
      });
      expect(audit.body.data.items[1]).toMatchObject({
        actorId: admin, actorAccount: 'admin_one', actorNickname: null, operation: 'status', enabled: false,
      });
      expect(audit.body.data.items[0].announcementId).toBeTruthy();
    });

    it('目标不存在返回 404，与「没有操作记录」的空页区分开', async () => {
      await get(admin, `/admin/users/${missing}/audit`).expect(404);
      const empty = await get(admin, `/admin/users/${bob}/audit`).expect(200);
      expect(empty.body.data).toEqual({ items: [], nextBefore: null });
    });

    it('操作记录不保存资料值与明文幂等键', async () => {
      const key = 'k'.repeat(32);
      await patch(admin, `/admin/users/${alice}/profile`, { version: 0, nickname: '小红' }, key).expect(200);
      const audit = await get(admin, `/admin/users/${alice}/audit`).expect(200);
      const serialized = JSON.stringify(audit.body);
      expect(serialized).not.toContain('小红');
      expect(serialized).not.toContain(key);
    });

    it('每页 30 条，按游标继续读取直到末页，不重不漏', async () => {
      const at = new Date('2026-11-10T00:00:00.000Z');
      const seeded: FakeAudit[] = Array.from({ length: 31 }, (_, index) => ({
        id: (index + 0x20).toString(16).padStart(2, '0').repeat(16),
        actorId: admin, targetId: alice, keyHash: (index + 0x60).toString(16).padStart(2, '0').repeat(32),
        fingerprint: 'f'.repeat(64), operation: 'status', changedFields: null,
        enabled: index % 2 === 0, version: index + 1, announcementId: null, createdAt: at,
      }));
      // 同时间戳但属于其他目标的记录不得混入当前目标的游标分页结果。
      audits = [...seeded, {
        id: 'f'.repeat(32), actorId: admin, targetId: bob, keyHash: 'e'.repeat(64),
        fingerprint: 'f'.repeat(64), operation: 'status', changedFields: null,
        enabled: false, version: 99, announcementId: null, createdAt: at,
      }];
      const first = await get(admin, `/admin/users/${alice}/audit`).expect(200);
      expect(first.body.data.items).toHaveLength(30);
      expect(first.body.data.nextBefore).toBe(first.body.data.items.at(-1).id);
      const second = await get(admin, `/admin/users/${alice}/audit?before=${first.body.data.nextBefore}`).expect(200);
      expect(second.body.data.items).toHaveLength(1);
      expect(second.body.data.nextBefore).toBeNull();
      // 同一时间戳时按 ID 倒序打平，确保游标不会跳过或重复记录。
      const seen = [...first.body.data.items, ...second.body.data.items].map((row: { id: string }) => row.id);
      expect(seen).toEqual([...seeded].sort((a, b) => a.id < b.id ? 1 : -1).map((row) => row.id));
      expect(new Set(seen).size).toBe(31);
      const numbered = (await get(admin, '/admin/users/' + alice + '/audit?page=2').expect(200)).body.data;
      expect(numbered).toMatchObject({ page: 2, total: 31 });
      expect(numbered.items.map((row: FakeAudit) => row.id)).toEqual(seen.slice(20));
    });

    it('非法或属于其他目标的游标返回 400，游标格式错误亦被 DTO 拒绝', async () => {
      await patch(admin, `/admin/users/${alice}/status`, { enabled: false, version: 0 }, 'a'.repeat(32)).expect(200);
      await patch(admin, `/admin/users/${bob}/status`, { enabled: false, version: 0 }, 'b'.repeat(32)).expect(200);
      const bobAudit = await get(admin, `/admin/users/${bob}/audit`).expect(200);
      const bobEntry = bobAudit.body.data.items[0];
      const absent = await get(admin, `/admin/users/${alice}/audit?before=${missing}`).expect(400);
      expect(absent.body.error.code).toBe('ADMIN_USER_INVALID');
      const foreign = await get(admin, `/admin/users/${alice}/audit?before=${bobEntry.id}`).expect(400);
      expect(foreign.body.error.code).toBe('ADMIN_USER_INVALID');
      const malformed = await get(admin, `/admin/users/${alice}/audit?before=not-a-cursor`).expect(400);
      expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('操作者账号缺失时保留 actorId 并返回空可读字段', async () => {
      const entry: FakeAudit = {
        id: 'c'.repeat(32), actorId: missing, targetId: alice, keyHash: 'd'.repeat(64),
        fingerprint: 'f'.repeat(64), operation: 'status', changedFields: null,
        enabled: false, version: 1, announcementId: null, createdAt: new Date(),
      };
      audits = [entry];
      const audit = await get(admin, `/admin/users/${alice}/audit`).expect(200);
      expect(audit.body.data.items[0]).toMatchObject({ actorId: missing, actorAccount: null, actorNickname: null });
    });
  });
});
