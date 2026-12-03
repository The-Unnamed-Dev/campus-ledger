import { randomBytes } from 'node:crypto';
import {
  ConflictException, HttpException, Inject, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import { SessionService, type Identity } from '../auth/session.service.js';
import { currentBudgetCycles } from '../budgets/budget-input.js';
import type { BudgetReadPrismaService } from '../budgets/budget-read-prisma.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { PointsService } from '../engagement/points.service.js';
import { currentStreak, dayText } from '../engagement/rules.js';
import { Prisma, type CategoryIcon, type GameBuilding, type GameCampus, type GameSeason, type LedgerDirection } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { matchScore, pickVisitors, presentCitizen } from './game-citizens.js';
import {
  hourlyMilli, LEGACY_VAULT_CAP_MILLI, MILLI_PER_COIN, settleVault, VAULT_CAP_MILLI, type Weather,
} from './game-production.js';
import {
  businessDayBounds, COINS_PER_POINT, DAILY_BUILD_LIMIT, demolitionRefund, exchangeWeekStart, familyOf, freeTiles,
  GAME_RULES_VERSION, INITIAL_COINS, jobsForLevel, LAND, MAX_BUILDING_LEVEL, mergeCost, seasonOf, seasonScore, staffForLevel,
  VAULT_CAP, WEEKLY_EXCHANGE_LIMIT,
} from './game-rules.js';
import { GAME_CAPABILITY, GAME_CLOCK, GAME_WEATHER_READS, type GameCapability, type GameClock } from './game-runtime.js';
import { monthlyBudget, presentSeason, seasonCycle, seasonRecord } from './game-seasons.js';

const TRANSACTION_TIMEOUT_MS = 5000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const WEATHER_ATTEMPTS = 3;
const SEASONS_PAGE_SIZE = 6;
const REFRESH_WEATHER = Symbol('REFRESH_WEATHER');
const gameId = (): string => randomBytes(16).toString('hex');
const dayDate = (day: string): Date => new Date(`${day}T00:00:00Z`);

interface Context { userId: string; now: Date; day: string; startedAt: Date; settledSeason: GameSeason | null }
type MutationScope = 'merge:v1' | 'demolish:v1' | 'exchange:v1' | 'residence:v1' | 'job:v1' | 'collect:v1';
type Mutation = { keyHash: string; scope: MutationScope; fingerprint: string };
type WeatherSample = { month: string; sampledAt: Date; weather: Weather };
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

function presentBuilding(building: GameBuilding, staff: string[], rate: bigint) {
  return {
    id: building.id, family: building.family, level: building.level,
    tile: { x: building.tileX, y: building.tileY }, staff, hourlyRate: Number(rate) / Number(MILLI_PER_COIN),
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
    @Inject(GAME_WEATHER_READS) private readonly weatherReads: BudgetReadPrismaService,
    private readonly points: PointsService,
  ) {}

  /** Spec 10 §12：读取也可能首次建档，因此与写接口一样在事务内锁定本人。 */
  campus(identity: Identity) {
    return this.run(identity, async (tx, ctx, weather) => {
      const streak = await this.streak(tx, ctx);
      await this.ensureVisitors(tx, ctx, streak);
      return this.snapshot(tx, ctx, weather, streak);
    });
  }

  async seasons(identity: Identity, cursor?: string) {
    this.assertEnabled();
    return this.prisma.$transaction(async tx => {
      await this.sessions.authorizeRead(tx, identity);
      const rows = await tx.gameSeason.findMany({
        where: { userId: identity.userId, ...(cursor && { season: { lt: cursor } }) },
        orderBy: { season: 'desc' }, take: SEASONS_PAGE_SIZE + 1,
      });
      const items = rows.slice(0, SEASONS_PAGE_SIZE).map(presentSeason);
      return { items, nextCursor: rows.length > SEASONS_PAGE_SIZE ? items.at(-1)!.season : null };
    }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: TRANSACTION_TIMEOUT_MS });
  }

  /** Spec 10 §4.3：把今天创建、尚未建楼的账目补建成 Lv1 楼。 */
  sync(identity: Identity) {
    return this.run(identity, async (tx, ctx, weather) => {
      const streak = await this.streak(tx, ctx);
      await this.ensureVisitors(tx, ctx, streak);
      const quotaKey = { userId: ctx.userId, businessDay: dayDate(ctx.day) };
      const used = (await tx.gameDailyQuota.findUnique({ where: { userId_businessDay: quotaKey } }))?.used ?? 0;
      const remaining = DAILY_BUILD_LIMIT - used;
      const built: Array<{ building: ReturnType<typeof presentBuilding>; entry: Prisma.InputJsonObject }> = [];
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
          built.push({ building: presentBuilding(building, [], hourlyMilli(building.level, null, weather)), entry: {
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
      return { built, landFull, campus: await this.snapshot(tx, ctx, weather, streak) };
    });
  }

  merge(identity: Identity, key: string, ids: readonly [string, string]) {
    return this.mutate(identity, key, 'merge:v1', [...ids].sort(), async (tx, ctx, weather) => {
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
      await tx.gameBuilding.update({ where: { userId: ctx.userId, id: kept.id }, data: { level } });
      await tx.gameBuilding.delete({ where: { userId: ctx.userId, id: removed.id } });
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: { coins: { decrement: fee } } });
      const snapshot = await this.snapshot(tx, ctx, weather);
      return { building: snapshot.buildings.find(({ id }) => id === kept.id)!, campus: snapshot };
    });
  }

  demolish(identity: Identity, key: string, id: string) {
    return this.mutate(identity, key, 'demolish:v1', [id], async (tx, ctx, weather) => {
      const building = await tx.gameBuilding.findUnique({ where: { userId: ctx.userId, id } });
      if (!building) throw conflict(ErrorCode.GAME_BUILDING_INVALID, '找不到该建筑');
      const refund = demolitionRefund(building.level);
      await tx.gameCitizen.updateMany({
        where: { userId: ctx.userId, buildingId: id }, data: { buildingId: null, assignedAt: null },
      });
      await tx.gameBuilding.delete({ where: { userId: ctx.userId, id } });
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: { coins: { increment: refund } } });
      return { refunded: Number(refund), campus: await this.snapshot(tx, ctx, weather) };
    });
  }

  residence(identity: Identity, key: string, id: string) {
    return this.mutate(identity, key, 'residence:v1', [id], async (tx, ctx, weather) => {
      const visitor = await tx.gameCitizen.findFirst({
        where: { id, userId: ctx.userId, status: 'visitor', visitDay: dayDate(ctx.day) },
        select: { id: true },
      });
      if (!visitor) throw conflict(ErrorCode.GAME_CITIZEN_INVALID, '该同学今天未到访或已入住');
      const citizen = await tx.gameCitizen.update({
        where: { id, userId: ctx.userId }, data: { status: 'resident', residentAt: ctx.now },
      });
      return { citizen: presentCitizen(citizen), campus: await this.snapshot(tx, ctx, weather) };
    });
  }

  job(identity: Identity, key: string, id: string, buildingId: string | null) {
    return this.mutate(identity, key, 'job:v1', [id, buildingId], async (tx, ctx, weather) => {
      const resident = await tx.gameCitizen.findFirst({ where: { id, userId: ctx.userId, status: 'resident' } });
      if (!resident) throw conflict(ErrorCode.GAME_CITIZEN_INVALID, '请选择已入住的本人同学');
      let family: string | undefined;
      if (buildingId !== null) {
        const building = await tx.gameBuilding.findUnique({ where: { id: buildingId, userId: ctx.userId } });
        if (!building) throw conflict(ErrorCode.GAME_BUILDING_INVALID, '找不到该建筑');
        family = building.family;
        if (resident.buildingId !== buildingId) {
          const staff = await tx.gameCitizen.count({ where: { userId: ctx.userId, buildingId, status: 'resident' } });
          if (staff >= jobsForLevel(building.level)) throw conflict(ErrorCode.GAME_JOB_FULL, '该建筑的岗位已满');
        }
      }
      // 选择当前岗位不改变派工顺序，合成时仍按原派工时间保留员工。
      const citizen = resident.buildingId === buildingId ? resident : await tx.gameCitizen.update({
        where: { id, userId: ctx.userId }, data: { buildingId, assignedAt: buildingId === null ? null : ctx.now },
      });
      return { citizen: presentCitizen(citizen, family), campus: await this.snapshot(tx, ctx, weather) };
    });
  }

  collect(identity: Identity, key: string) {
    return this.mutate(identity, key, 'collect:v1', [], async (tx, ctx, weather) => {
      const { vaultMilli } = await tx.gameCampus.findUniqueOrThrow({
        where: { userId: ctx.userId }, select: { vaultMilli: true },
      });
      const collected = vaultMilli / MILLI_PER_COIN;
      await tx.gameCampus.update({ where: { userId: ctx.userId }, data: {
        coins: { increment: collected }, vaultMilli: 0n, vaultRemainder: null,
      } });
      return { collected: Number(collected), campus: await this.snapshot(tx, ctx, weather) };
    });
  }

  exchange(identity: Identity, key: string, points: number) {
    return this.mutate(identity, key, 'exchange:v1', [String(points)], async (tx, ctx, weather) => {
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
        campus: await this.snapshot(tx, ctx, weather, undefined, { available: true, weekRemaining: remaining }) };
    });
  }

  private async exchangeRemaining(tx: Prisma.TransactionClient, userId: string, weekStart: Date): Promise<number> {
    const used = await tx.gameExchange.aggregate({ where: { userId, weekStart }, _sum: { points: true } });
    return Math.max(0, WEEKLY_EXCHANGE_LIMIT - (used._sum.points ?? 0));
  }

  private mutate<T extends Prisma.InputJsonObject>(
    identity: Identity, key: string, scope: MutationScope, payload: readonly (string | null)[],
    work: (tx: Prisma.TransactionClient, ctx: Context, weather: Weather) => Promise<T>,
  ) {
    const keyHash = digestIdempotencyKey(key);
    const fingerprint = digestIdempotencyKey(JSON.stringify(['game-request:v1', scope, ...payload]));
    return this.run(identity, work, { keyHash, scope, fingerprint });
  }

  private async streak(tx: Prisma.TransactionClient, { userId, day }: Context): Promise<number> {
    const days = await tx.activityDay.findMany({
      where: { userId, businessDay: { lte: dayDate(day) } }, select: { businessDay: true },
    });
    return currentStreak(days.map(({ businessDay }) => dayText(businessDay)), day);
  }

  private async ensureVisitors(tx: Prisma.TransactionClient, { userId, day }: Context, streak: number): Promise<void> {
    const businessDay = dayDate(day);
    if (await tx.gameVisitDay.findUnique({ where: { userId_businessDay: { userId, businessDay } } })) return;
    await tx.gameCitizen.deleteMany({ where: { userId, status: 'visitor', visitDay: { lt: businessDay } } });
    const residents = await tx.gameCitizen.findMany({ where: { userId, status: 'resident' }, select: { templateKey: true } });
    const keys = pickVisitors(userId, day, streak, new Set(residents.map(({ templateKey }) => templateKey)));
    if (keys.length > 0) await tx.gameCitizen.createMany({ data: keys.map((templateKey) => ({
      id: gameId(), userId, templateKey, status: 'visitor', visitDay: businessDay,
    })) });
    await tx.gameVisitDay.create({ data: { userId, businessDay } });
  }

  private readWeather(identity: Identity): Promise<WeatherSample> {
    return this.weatherReads.$transaction(async (tx) => {
      const sampledAt = await this.clock(tx);
      await this.sessions.authorizeRead(tx, identity);
      const cycle = currentBudgetCycles(sampledAt).find(({ period }) => period === 'month')!;
      const { weather } = await monthlyBudget(tx, identity.userId, cycle);
      return { month: seasonOf(cycle.start), sampledAt, weather };
    }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: TRANSACTION_TIMEOUT_MS });
  }

  /** 使用事务内最新的岗位状态和结算进度，再执行本次游戏写入。 */
  private async settle(tx: Prisma.TransactionClient, campus: GameCampus, now: Date, weather: Weather, seasonStart?: Date): Promise<GameCampus> {
    const { userId } = campus;
    const upgrade = campus.rulesVersion === 'campus-v1';
    if (now <= campus.settledAt) {
      return upgrade ? tx.gameCampus.update({ where: { userId }, data: { rulesVersion: GAME_RULES_VERSION } }) : campus;
    }

    const cap = upgrade ? LEGACY_VAULT_CAP_MILLI : VAULT_CAP_MILLI;
    let production = 0n;
    if (campus.vaultMilli < cap) {
      const buildings = await tx.gameBuilding.findMany({
        where: { userId, ...(seasonStart && { createdAt: { gte: seasonStart, lt: now } }) },
        select: { createdAt: true, family: true, level: true, citizens: {
          where: { userId, status: 'resident' }, select: { templateKey: true, assignedAt: true },
        } },
      });
      const end = now.getTime();
      for (const { createdAt, family, level, citizens } of buildings) {
        const start = Math.max(campus.settledAt.getTime(), createdAt.getTime());
        if (start >= end) continue;
        if (citizens.length === 0) {
          // 旧校园第一次结算只结原有岗位收益，空楼从本次结算时刻开始计产。
          if (!upgrade) production += BigInt(end - start) * hourlyMilli(level, null, weather);
          continue;
        }
        for (const { templateKey, assignedAt } of citizens) {
          const elapsed = end - Math.max(start, assignedAt?.getTime() ?? start);
          if (elapsed > 0) production += BigInt(elapsed) * hourlyMilli(level, matchScore(templateKey, family), weather);
        }
      }
    }
    const vault = settleVault(campus.vaultMilli, campus.vaultRemainder, production, cap);
    return tx.gameCampus.update({ where: { userId }, data: {
      ...vault, settledAt: now, ...(upgrade ? { rulesVersion: GAME_RULES_VERSION } : {}),
    } });
  }

  private async rollSeason(tx: Prisma.TransactionClient, campus: GameCampus, day: string, now: Date) {
    const season = seasonOf(day);
    if (campus.season >= season) return { campus, settledSeason: null };

    const { userId } = campus;
    const { start } = businessDayBounds(`${season}-01`);
    const where = { userId, createdAt: { lt: start } };
    const older = await tx.gameBuilding.findMany({
      where, orderBy: [{ tileY: 'asc' }, { tileX: 'asc' }],
      select: { id: true, family: true, level: true, tileX: true, tileY: true, createdAt: true },
    });

    // 旧服务跨月仍可补建。按楼的创建月份区分，结算最近一个有楼的旧月，保留本月的楼和岗位。
    const dated = older.map(building => ({ building, season: seasonOf(businessDateAt(building.createdAt)) }));
    const latest = dated.reduce((month, item) => item.season > month ? item.season : month, '');
    let vault = campus.vaultMilli;
    let settledSeason: GameSeason | null = null;
    if (latest) {
      const cycle = seasonCycle(latest);
      const budget = await monthlyBudget(tx, userId, cycle);
      const closing = businessDayBounds(cycle.end).start;
      const closingCampus = await this.settle(tx, campus, closing, budget.weather, businessDayBounds(cycle.start).start);
      vault = closingCampus.vaultMilli;
      const buildings = dated.filter(item => item.season === latest).map(item => item.building);
      settledSeason = await tx.gameSeason.create({ data: {
        userId, season: latest, ...seasonRecord(buildings, budget.met), vaultCoins: Number(vault / MILLI_PER_COIN), settledAt: now,
      } });
      await tx.gameCitizen.updateMany({
        where: { userId, buildingId: { in: older.map(building => building.id) } },
        data: { buildingId: null, assignedAt: null },
      });
      await tx.gameBuilding.deleteMany({ where });
    }

    const updated = await tx.gameCampus.update({ where: { userId }, data: {
      season, vaultMilli: 0n, vaultRemainder: null,
      coins: { increment: vault / MILLI_PER_COIN + BigInt(settledSeason?.buildingCoins ?? 0) },
      // 无人访问的月份不补产，也不重复计算旧服务已结算的时段。
      settledAt: campus.settledAt > start ? campus.settledAt : start,
    } });
    return { campus: updated, settledSeason };
  }

  private async grantSeasonPoints(tx: Prisma.TransactionClient, userId: string, now: Date, settledSeason: GameSeason | null) {
    const pending = settledSeason?.pointsReward ? settledSeason : await tx.gameSeason.findFirst({
      where: { userId, pointsGrantedAt: null, pointsReward: { gt: 0 } }, orderBy: { season: 'asc' },
    });
    if (!pending) return settledSeason;
    const pointsGrantedAt = await this.points.grantCampusSeason(tx, {
      userId, season: pending.season, points: pending.pointsReward, now,
    });
    if (!pointsGrantedAt) return settledSeason;
    const granted = await tx.gameSeason.update({
      where: { userId_season: { userId, season: pending.season } }, data: { pointsGrantedAt },
    });
    return granted.season === settledSeason?.season ? granted : settledSeason;
  }

  private async snapshot(tx: Prisma.TransactionClient, ctx: Context, weather: Weather, streak?: number, knownExchange?: ExchangeStatus) {
    const campus = await tx.gameCampus.findUniqueOrThrow({ where: { userId: ctx.userId } });
    const buildings = await tx.gameBuilding.findMany({
      where: { userId: ctx.userId }, orderBy: [{ tileY: 'asc' }, { tileX: 'asc' }],
    });
    const citizens = await tx.gameCitizen.findMany({
      where: { userId: ctx.userId, OR: [{ status: 'resident' }, { status: 'visitor', visitDay: dayDate(ctx.day) }] },
      orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    });
    const buildingsById = new Map(buildings.map((building) => [building.id, building]));
    const staffByBuilding = new Map<string, { ids: string[]; rate: bigint }>();
    const profiles = [];
    for (const citizen of citizens) {
      const building = citizen.buildingId === null ? undefined : buildingsById.get(citizen.buildingId);
      const profile = presentCitizen(citizen, building?.family);
      profiles.push(profile);
      if (!building || profile.matchScore === null) continue;
      const staff = staffByBuilding.get(building.id) ?? { ids: [], rate: 0n };
      staff.ids.push(citizen.id);
      staff.rate += hourlyMilli(building.level, profile.matchScore, weather);
      staffByBuilding.set(building.id, staff);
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
      vault: { amount: Number(campus.vaultMilli / MILLI_PER_COIN), cap: VAULT_CAP },
      land: { columns: LAND.columns, rows: LAND.rows },
      buildings: buildings.map((building) => {
        const staff = staffByBuilding.get(building.id);
        return presentBuilding(building, staff?.ids ?? [], staff?.rate ?? hourlyMilli(building.level, null, weather));
      }),
      citizens: profiles,
      quota: { used: quota?.used ?? 0, limit: DAILY_BUILD_LIMIT },
      weather,
      streakDays: streak ?? await this.streak(tx, ctx),
      exchange,
      seasonHistoryAvailable: true,
      settledSeason: ctx.settledSeason ? presentSeason(ctx.settledSeason) : null,
    };
  }

  private async run<T extends Prisma.InputJsonObject>(identity: Identity,
    work: (tx: Prisma.TransactionClient, ctx: Context, weather: Weather) => Promise<T>, mutation?: Mutation): Promise<T> {
    this.assertEnabled();
    let workCompleted = false;
    try {
      const { userId } = identity;
      const receiptKey = mutation && { userId, keyHash: mutation.keyHash };
      // 只判断持久幂等键是否存在。结果、过期时间和授权仍在加锁事务内复核。
      const hasReceipt = receiptKey && await this.prisma.gameRequest.findUnique({
        where: { userId_keyHash: receiptKey }, select: { keyHash: true },
      });
      let sample = hasReceipt ? undefined : await this.readWeather(identity);
      for (let attempt = 0; attempt < WEATHER_ATTEMPTS; attempt += 1) {
        const result = await this.prisma.$transaction<T | typeof REFRESH_WEATHER>(async (tx) => {
          // 先锁账号，再锁本人校园。天气聚合期间没有持有这两个锁。
          await this.sessions.authorizeWrite(tx, identity);
          const now = await this.clock(tx);
          const day = businessDateAt(now);
          if (mutation && receiptKey) {
            const receipt = await tx.gameRequest.findUnique({ where: { userId_keyHash: receiptKey } });
            if (receipt) {
              if (receipt.scope !== mutation.scope || receipt.fingerprint !== mutation.fingerprint) {
                throw conflict(ErrorCode.IDEMPOTENCY_CONFLICT, '请求标识与原操作不一致');
              }
              if (!receipt.result || !receipt.receiptExpiresAt || receipt.receiptExpiresAt <= now) {
                throw conflict(ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE, '原请求已完成，请刷新校园确认结果');
              }
              workCompleted = true;
              return receipt.result as T;
            }
          }
          if (sample?.month !== seasonOf(day)) return REFRESH_WEATHER;
          const where = { userId };
          // 只对存在的校园显式加锁。未建档时由账号锁串行化，避免给不存在的主键加间隙锁。
          const hasCampus = await tx.gameCampus.findUnique({ where, select: { userId: true } });
          if (hasCampus) await tx.$queryRaw`SELECT user_id FROM game_campuses WHERE user_id = ${userId} FOR UPDATE`;
          const existing = hasCampus ? await tx.gameCampus.findUniqueOrThrow({ where }) : null;
          // 已有较新的结算且本次还有产量要结算时，重新取样，避免用旧天气结算后续时段。
          if (existing && sample.sampledAt < existing.settledAt && now > existing.settledAt) return REFRESH_WEATHER;
          const startedAt = await this.ensureControl(tx, now);
          const campus = existing ?? await this.createCampus(tx, userId, now, day);
          const rollover = await this.rollSeason(tx, campus, day, now);
          await this.settle(tx, rollover.campus, now, sample.weather);
          const settledSeason = await this.grantSeasonPoints(tx, userId, now, rollover.settledSeason);
          const value = await work(tx, { userId, now, day, startedAt, settledSeason }, sample.weather);
          if (mutation) await tx.gameRequest.create({ data: {
            userId, ...mutation, result: value, createdAt: now,
            receiptExpiresAt: new Date(now.getTime() + RECEIPT_TTL_MS),
          } });
          workCompleted = true;
          return value;
        }, { maxWait: 1500, timeout: TRANSACTION_TIMEOUT_MS });
        if (result !== REFRESH_WEATHER) return result;
        if (attempt + 1 < WEATHER_ATTEMPTS) sample = await this.readWeather(identity);
      }
      throw new ServiceUnavailableException();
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

  private assertEnabled() {
    if (!this.capability.enabled) {
      throw new ServiceUnavailableException({ code: ErrorCode.GAME_UNAVAILABLE, message: '青禾校园暂未开放' });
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

  private createCampus(tx: Prisma.TransactionClient, userId: string, now: Date, day: string): Promise<GameCampus> {
    return tx.gameCampus.create({ data: {
      userId, rulesVersion: GAME_RULES_VERSION, season: seasonOf(day), coins: INITIAL_COINS,
      vaultMilli: 0n, settledAt: now, createdAt: now,
    } });
  }
}
