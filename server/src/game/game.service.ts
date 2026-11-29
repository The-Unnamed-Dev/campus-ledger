import { randomBytes } from 'node:crypto';
import {
  ConflictException, HttpException, Inject, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { PointsService } from '../engagement/points.service.js';
import { Prisma, type CategoryIcon, type GameBuilding, type LedgerDirection } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  businessDayBounds, COINS_PER_POINT, DAILY_BUILD_LIMIT, demolitionRefund, exchangeWeekStart, familyOf, freeTiles,
  GAME_RULES_VERSION, INITIAL_COINS, LAND, MAX_BUILDING_LEVEL, mergeCost, seasonOf, seasonScore, staffForLevel,
  VAULT_CAP, WEEKLY_EXCHANGE_LIMIT,
} from './game-rules.js';
import { GAME_CAPABILITY, GAME_CLOCK, type GameCapability, type GameClock } from './game-runtime.js';

const TRANSACTION_TIMEOUT_MS = 5000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const gameId = (): string => randomBytes(16).toString('hex');
const dayDate = (day: string): Date => new Date(`${day}T00:00:00Z`);

interface Context { userId: string; now: Date; day: string; startedAt: Date }
type MutationScope = 'merge:v1' | 'demolish:v1' | 'exchange:v1';
type ExchangeStatus = { available: boolean; weekRemaining: number };
const conflict = (code: ErrorCode, message: string) => new ConflictException({ code, message });

/**
 * Spec 10 §4.3 候选账目。分期只取期序 1；建过楼的账目以 game_build_sources 永久排除（楼后来被合成或拆除也不会重建）。
 * 走 (user_id, created_at, id) 索引只扫描当天范围，历史账量增长不拉长持锁时间。导出供执行计划检查使用。
 */
export function buildCandidatesQuery(userId: string, from: Date, end: Date, limit: number): Prisma.Sql {
  return Prisma.sql`
    SELECT e.id, e.direction, e.amount_minor AS amountMinor, e.occurred_on AS occurredOn,
           c.icon, c.name AS categoryName
    FROM ledger_entries e
    LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
    LEFT JOIN ledger_installment_periods p ON p.user_id = e.user_id AND p.original_entry_id = e.id
    WHERE e.user_id = ${userId} AND e.created_at >= ${from} AND e.created_at < ${end}
      AND (p.period_index IS NULL OR p.period_index = 1)
      AND NOT EXISTS (SELECT 1 FROM game_build_sources s WHERE s.user_id = e.user_id AND s.entry_id = e.id)
    ORDER BY e.created_at, e.id
    LIMIT ${limit}`;
}

interface Candidate {
  id: string;
  direction: LedgerDirection;
  amountMinor: bigint;
  occurredOn: Date;
  icon: CategoryIcon | null;
  categoryName: string | null;
}

function presentBuilding(building: GameBuilding, staff: string[] = []) {
  return {
    id: building.id, family: building.family, level: building.level,
    tile: { x: building.tileX, y: building.tileY }, staff, hourlyRate: 0,
  };
}

@Injectable()
export class GameService {
  private readonly logger = new Logger(GameService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    @Inject(GAME_CLOCK) private readonly clock: GameClock,
    @Inject(GAME_CAPABILITY) private readonly capability: GameCapability,
    private readonly points: PointsService,
  ) {}

  /** Spec 10 §12：读取也可能首次建档，因此与写接口一样在事务内锁定本人。 */
  campus(identity: Identity) {
    return this.run(identity, (tx, ctx) => this.snapshot(tx, ctx));
  }

  /** Spec 10 §4.3：把今天创建、尚未建楼的账目补建成 Lv1 楼。 */
  sync(identity: Identity) {
    return this.run(identity, async (tx, ctx) => {
      const quotaKey = { userId: ctx.userId, businessDay: dayDate(ctx.day) };
      const used = (await tx.gameDailyQuota.findUnique({ where: { userId_businessDay: quotaKey } }))?.used ?? 0;
      const remaining = DAILY_BUILD_LIMIT - used;
      const built: Array<{ building: ReturnType<typeof presentBuilding>; entry: Record<string, unknown> }> = [];
      let landFull = false;
      if (remaining > 0) {
        const occupied = await tx.gameBuilding.findMany({ where: { userId: ctx.userId }, select: { tileX: true, tileY: true } });
        const free = freeTiles(occupied);
        const { start, end } = businessDayBounds(ctx.day);
        const from = ctx.startedAt > start ? ctx.startedAt : start;
        const candidates = await tx.$queryRaw<Candidate[]>(buildCandidatesQuery(ctx.userId, from, end, remaining));
        landFull = candidates.length > free.length;
        const count = Math.min(candidates.length, free.length);
        for (let index = 0; index < count; index += 1) {
          const entry = candidates[index]!;
          const tile = free[index]!;
          const building = await tx.gameBuilding.create({ data: {
            id: gameId(), userId: ctx.userId, family: familyOf(entry.icon), level: 1, tileX: tile.x, tileY: tile.y,
            sourceEntryId: entry.id, createdAt: ctx.now,
          } });
          await tx.gameBuildSource.create({ data: {
            userId: ctx.userId, entryId: entry.id, businessDay: dayDate(ctx.day), createdAt: ctx.now,
          } });
          built.push({ building: presentBuilding(building), entry: {
            id: entry.id, direction: entry.direction, amount: formatMinorAmount(BigInt(entry.amountMinor)),
            categoryName: entry.categoryName, occurredOn: entry.occurredOn.toISOString().slice(0, 10),
          } });
        }
        if (count > 0) {
          await tx.gameDailyQuota.upsert({
            where: { userId_businessDay: quotaKey }, create: { ...quotaKey, used: count }, update: { used: used + count },
          });
        }
      }
      return { built, landFull, campus: await this.snapshot(tx, ctx) };
    });
  }

  merge(identity: Identity, key: string, ids: readonly [string, string]) {
    return this.mutate(identity, key, 'merge:v1', [...ids].sort(), async (tx, ctx) => {
      const buildings = await tx.gameBuilding.findMany({
        where: { userId: ctx.userId, id: { in: [...ids] } },
        orderBy: [{ tileY: 'asc' }, { tileX: 'asc' }],
      });
      const [kept, removed] = buildings;
      if (!kept || !removed || kept.family !== removed.family || kept.level !== removed.level) {
        throw conflict(ErrorCode.GAME_MERGE_INVALID, '请选择本人两栋种类和等级相同的建筑');
      }
      if (kept.level >= MAX_BUILDING_LEVEL) throw conflict(ErrorCode.GAME_MAX_LEVEL, '建筑已达到最高等级');
      const level = kept.level + 1;
      const fee = mergeCost(level);
      const campus = await tx.gameCampus.findUniqueOrThrow({ where: { userId: ctx.userId }, select: { coins: true } });
      if (campus.coins < fee) throw conflict(ErrorCode.GAME_COINS_INSUFFICIENT, '青禾币不足');

      const assigned = await tx.gameCitizen.findMany({
        where: { userId: ctx.userId, buildingId: { in: [...ids] }, status: 'resident' },
        select: { id: true, buildingId: true, assignedAt: true },
      });
      const staff = staffForLevel(assigned, level);
      const transfers = staff.kept.filter(({ buildingId }) => buildingId === removed.id).map(({ id }) => id);
      const released = staff.released.map(({ id }) => id);
      if (transfers.length) await tx.gameCitizen.updateMany({
        where: { userId: ctx.userId, id: { in: transfers } }, data: { buildingId: kept.id },
      });
      if (released.length) await tx.gameCitizen.updateMany({
        where: { userId: ctx.userId, id: { in: released } }, data: { buildingId: null, assignedAt: null },
      });
      const upgraded = await tx.gameBuilding.update({ where: { userId: ctx.userId, id: kept.id }, data: { level } });
      await tx.gameBuilding.delete({ where: { userId: ctx.userId, id: removed.id } });
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: { coins: { decrement: fee } } });
      return { building: presentBuilding(upgraded, staff.kept.map(({ id }) => id)), campus: await this.snapshot(tx, ctx) };
    });
  }

  demolish(identity: Identity, key: string, id: string) {
    return this.mutate(identity, key, 'demolish:v1', [id], async (tx, ctx) => {
      const building = await tx.gameBuilding.findUnique({ where: { userId: ctx.userId, id } });
      if (!building) throw conflict(ErrorCode.GAME_BUILDING_INVALID, '找不到该建筑');
      const refund = demolitionRefund(building.level);
      await tx.gameCitizen.updateMany({
        where: { userId: ctx.userId, buildingId: id }, data: { buildingId: null, assignedAt: null },
      });
      await tx.gameBuilding.delete({ where: { userId: ctx.userId, id } });
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: { coins: { increment: refund } } });
      return { refunded: Number(refund), campus: await this.snapshot(tx, ctx) };
    });
  }

  exchange(identity: Identity, key: string, points: number) {
    return this.mutate(identity, key, 'exchange:v1', [String(points)], async (tx, ctx) => {
      if (!await this.points.campusExchangeAvailable(tx)) {
        throw new ServiceUnavailableException({ code: ErrorCode.GAME_EXCHANGE_UNAVAILABLE });
      }
      const weekStart = exchangeWeekStart(ctx.day);
      const weekRemaining = await this.exchangeRemaining(tx, ctx.userId, weekStart);
      if (points > weekRemaining) throw conflict(ErrorCode.GAME_EXCHANGE_LIMIT, '兑换数量超过本周剩余额度');
      const coinsSpent = points * COINS_PER_POINT;
      const coins = BigInt(coinsSpent);
      const wallet = await tx.gameCampus.findUniqueOrThrow({ where: { userId: ctx.userId }, select: { coins: true } });
      if (wallet.coins < coins) throw conflict(ErrorCode.GAME_COINS_INSUFFICIENT, '青禾币余额不足');

      const id = gameId();
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: { coins: { decrement: coins } } });
      await this.points.grantCampusExchange(tx, { userId: ctx.userId, id, points, now: ctx.now });
      await tx.gameExchange.create({ data: { id, userId: ctx.userId, weekStart, coins, points, createdAt: ctx.now } });
      const remaining = weekRemaining - points;
      return { points, coinsSpent, weekRemaining: remaining,
        campus: await this.snapshot(tx, ctx, { available: true, weekRemaining: remaining }) };
    });
  }

  private async exchangeRemaining(tx: Prisma.TransactionClient, userId: string, weekStart: Date): Promise<number> {
    const used = await tx.gameExchange.aggregate({ where: { userId, weekStart }, _sum: { points: true } });
    return Math.max(0, WEEKLY_EXCHANGE_LIMIT - (used._sum.points ?? 0));
  }

  private mutate<T extends Prisma.InputJsonObject>(
    identity: Identity, key: string, scope: MutationScope, payload: readonly string[],
    work: (tx: Prisma.TransactionClient, ctx: Context) => Promise<T>,
  ) {
    const keyHash = digestIdempotencyKey(key);
    const fingerprint = digestIdempotencyKey(JSON.stringify(['game-request:v1', scope, ...payload]));
    return this.run(identity, async (tx, ctx) => {
      // 校园锁将相同账号的写入串行化，回执与业务状态一起提交。
      const receiptKey = { userId: ctx.userId, keyHash };
      const receipt = await tx.gameRequest.findUnique({ where: { userId_keyHash: receiptKey } });
      if (receipt) {
        if (receipt.scope !== scope || receipt.fingerprint !== fingerprint) {
          throw conflict(ErrorCode.IDEMPOTENCY_CONFLICT, '请求标识与原操作不一致');
        }
        if (!receipt.result || !receipt.receiptExpiresAt || receipt.receiptExpiresAt <= ctx.now) {
          throw conflict(ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE, '原请求已完成，请刷新校园确认结果');
        }
        return receipt.result as T;
      }
      const result = await work(tx, ctx);
      await tx.gameRequest.create({ data: {
        ...receiptKey, scope, fingerprint, result, createdAt: ctx.now,
        receiptExpiresAt: new Date(ctx.now.getTime() + RECEIPT_TTL_MS),
      } });
      return result;
    });
  }

  private async snapshot(tx: Prisma.TransactionClient, ctx: Context, knownExchange?: ExchangeStatus) {
    const campus = await tx.gameCampus.findUniqueOrThrow({ where: { userId: ctx.userId } });
    const buildings = await tx.gameBuilding.findMany({
      where: { userId: ctx.userId }, orderBy: [{ tileY: 'asc' }, { tileX: 'asc' }],
    });
    const employees = await tx.gameCitizen.findMany({
      where: { userId: ctx.userId, status: 'resident', buildingId: { not: null } },
      orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { id: true, buildingId: true },
    });
    const staffByBuilding = new Map<string, string[]>();
    for (const employee of employees) {
      if (!employee.buildingId) continue;
      const staff = staffByBuilding.get(employee.buildingId) ?? [];
      staff.push(employee.id);
      staffByBuilding.set(employee.buildingId, staff);
    }
    const quota = await tx.gameDailyQuota.findUnique({
      where: { userId_businessDay: { userId: ctx.userId, businessDay: dayDate(ctx.day) } },
    });
    const exchange = knownExchange ?? {
      available: await this.points.campusExchangeAvailable(tx),
      weekRemaining: await this.exchangeRemaining(tx, ctx.userId, exchangeWeekStart(ctx.day)),
    };
    return {
      rulesVersion: campus.rulesVersion,
      businessDay: ctx.day,
      serverNow: ctx.now.toISOString(),
      season: seasonOf(ctx.day),
      seasonScore: seasonScore(buildings.map(({ level }) => level)),
      coins: Number(campus.coins),
      vault: { amount: Number(campus.vaultMilli / 1000n), cap: VAULT_CAP },
      land: { columns: LAND.columns, rows: LAND.rows },
      buildings: buildings.map((building) => presentBuilding(building, staffByBuilding.get(building.id))),
      // 以下字段由后续子 issue 接入：同学 #131、天气 #131、连续天数 Spec 09、赛季结算 #135。
      citizens: [],
      quota: { used: quota?.used ?? 0, limit: DAILY_BUILD_LIMIT },
      weather: null,
      streakDays: 0,
      exchange,
      settledSeason: null,
    };
  }

  private async run<T>(identity: Identity, work: (tx: Prisma.TransactionClient, ctx: Context) => Promise<T>): Promise<T> {
    if (!this.capability.enabled) {
      throw new ServiceUnavailableException({ code: ErrorCode.GAME_UNAVAILABLE, message: '青禾校园暂未开放' });
    }
    let workCompleted = false;
    try {
      return await this.prisma.$transaction(async (tx) => {
        // 先锁账号（与记账写入同一顺序），再锁本人校园；不同用户互不阻塞。
        await this.sessions.authorizeWrite(tx, identity);
        const now = await this.clock(tx);
        const startedAt = await this.ensureControl(tx, now);
        await this.ensureCampus(tx, identity.userId, now);
        await tx.$queryRaw`SELECT user_id FROM game_campuses WHERE user_id = ${identity.userId} FOR UPDATE`;
        const result = await work(tx, { userId: identity.userId, now, day: businessDateAt(now), startedAt });
        workCompleted = true;
        return result;
      }, { maxWait: 1500, timeout: TRANSACTION_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (!workCompleted && !(error instanceof Prisma.PrismaClientKnownRequestError ||
        error instanceof Prisma.PrismaClientUnknownRequestError || error instanceof Prisma.PrismaClientInitializationError)) {
        throw new InternalServerErrorException('校园事务发生未预期异常');
      }
      // 只记录安全的 Prisma 错误码，不记录可能包含 SQL 或参数的消息。
      const code = error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code) ? error.code : 'UNKNOWN';
      this.logger.warn(`校园事务结果不可确认，Prisma 错误码=${code}`);
      throw new ServiceUnavailableException();
    }
  }

  /** Spec 10 §13.2：首次在开关打开时访问写入启用时刻，之后不再改变。 */
  private async ensureControl(tx: Prisma.TransactionClient, now: Date): Promise<Date> {
    const existing = await tx.gameControl.findUnique({ where: { id: 1 } });
    if (existing) return existing.startedAt;
    // 并发首次访问时只有一条写入生效，其余读取已写入的时刻。REPEATABLE READ 下普通查询沿用
    // 事务快照，看不到其他账号的事务刚提交的行；加锁读取总是读到已提交的最新版本。
    await tx.$executeRaw`INSERT IGNORE INTO game_control (id, started_at) VALUES (1, ${now})`;
    const [control] = await tx.$queryRaw<Array<{ startedAt: Date }>>`
      SELECT started_at AS startedAt FROM game_control WHERE id = 1 FOR SHARE`;
    if (!(control?.startedAt instanceof Date)) throw new Error('GAME_CONTROL_MISSING');
    return control.startedAt;
  }

  private async ensureCampus(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<void> {
    if (await tx.gameCampus.findUnique({ where: { userId }, select: { userId: true } })) return;
    await tx.gameCampus.create({ data: {
      userId, rulesVersion: GAME_RULES_VERSION, season: seasonOf(businessDateAt(now)), coins: INITIAL_COINS,
      vaultMilli: 0n, settledAt: now, createdAt: now,
    } });
  }
}
