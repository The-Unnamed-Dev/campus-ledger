import { ConflictException, HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AuthKeys, equalDigest, sha256 } from '../auth/auth-config.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { type PointsAccount, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { databaseNow, ENGAGEMENT_CLOCK, type EngagementClock } from './activity.js';
import { businessDay, currentStreak, dayDate, dayText, engagementId, invalidEngagement, MAX_POINTS, nextReset, recordTaskEnabled, REWARD, RULES, streakMilestones } from './rules.js';

const conflict = (code: string, message: string) => new ConflictException({ code, message });
const QUESTION_MINIMUM = 30n;
type Snapshot = { accountVersion: number; balance: string; lastSequence: string };
type Cursor = { snapshot: Snapshot; last: string };

@Injectable()
export class PointsService {
  private readonly logger = new Logger(PointsService.name);
  private reservationCursor?: { expires_at: Date; user_id: string; operation_id: string };
  private reservationCutoff?: Date;
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService, private readonly keys: AuthKeys,
    @Inject(ENGAGEMENT_CLOCK) private readonly clock: EngagementClock) {}

  private async active(tx: Prisma.TransactionClient, recovery = false) {
    if (!recovery && process.env['ENGAGEMENT_ENABLED'] !== 'true') throw new ServiceUnavailableException();
    if (!this.keys.config.keys.has(this.keys.config.activeKeyId)) throw new ServiceUnavailableException('积分签名配置未就绪');
    const control = await tx.engagementControl.findUnique({ where: { id: 1 } });
    const now = await this.clock(tx);
    if (!control?.startedAt || now < control.startedAt) throw new ServiceUnavailableException();
    const [permissions] = await tx.$queryRaw<Array<{
      matched: bigint | number; forbidden: bigint | number; roles: string;
      tableReads: bigint | number; tableInserts: bigint | number;
    }>>`
      WITH grants_for_points AS (
        SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE, FALSE AS table_scope FROM information_schema.USER_PRIVILEGES
        UNION ALL
        SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE, FALSE FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA = DATABASE()
        UNION ALL
        SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE, TRUE FROM information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'point_entries'
        UNION ALL
        SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE, FALSE FROM information_schema.COLUMN_PRIVILEGES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'point_entries'
      )
      SELECT COUNT(*) AS matched,
        COUNT(CASE WHEN PRIVILEGE_TYPE NOT IN ('SELECT', 'INSERT', 'USAGE') OR IS_GRANTABLE = 'YES' THEN 1 END) AS forbidden,
        COUNT(CASE WHEN table_scope AND PRIVILEGE_TYPE = 'SELECT' THEN 1 END) AS tableReads,
        COUNT(CASE WHEN table_scope AND PRIVILEGE_TYPE = 'INSERT' THEN 1 END) AS tableInserts,
        CURRENT_ROLE() AS roles
      FROM grants_for_points
      WHERE GRANTEE = CONCAT(CHAR(39), LEFT(CURRENT_USER(), CHAR_LENGTH(CURRENT_USER()) - CHAR_LENGTH(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)) - 1),
        CHAR(39), '@', CHAR(39), SUBSTRING_INDEX(CURRENT_USER(), '@', -1), CHAR(39))`;
    // Grant inheritance is additive: a broad schema grant cannot be undone by a
    // narrower table grant. Reject it (and role inheritance) instead of pretending
    // the append-only account is correctly provisioned. Inactive assigned roles
    // require the admin-only activation check in scripts/db/engagement-roles.mjs.
    if (!permissions || permissions.matched <= 0 || (permissions.forbidden !== 0n && permissions.forbidden !== 0) || permissions.roles !== 'NONE') throw new ServiceUnavailableException('积分流水权限未就绪');
    return { now, startedAt: control.startedAt, canAppend: permissions.tableReads > 0 && permissions.tableInserts > 0 };
  }

  private async transaction<T>(identity: Identity, work: (tx: Prisma.TransactionClient) => Promise<T>, read = false): Promise<T> {
    try {
      return await this.prisma.$transaction(async tx => {
        if (read) await this.sessions.authorizeRead(tx, identity);
        else await this.sessions.authorizeWrite(tx, identity);
        return work(tx);
      }, { isolationLevel: read ? 'RepeatableRead' : 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const known = error instanceof Prisma.PrismaClientKnownRequestError ? error : undefined;
      const code = known?.code ?? 'UNKNOWN';
      const cause = known?.meta?.['driverAdapterError'] as { cause?: { originalCode?: unknown } } | undefined;
      const original = cause?.cause?.originalCode;
      const driver = typeof original === 'string' && /^[0-9]{1,5}$/.test(original) ? original : 'UNKNOWN';
      this.logger.warn(`ENGAGEMENT_TRANSACTION_UNCONFIRMED code=${code} driver=${driver}`);
      throw new ServiceUnavailableException();
    }
  }

  private async reconcile(tx: Prisma.TransactionClient, account: PointsAccount) {
    const [entries, reservations] = await Promise.all([
      tx.pointEntry.aggregate({ where: { userId: account.userId }, _sum: { delta: true }, _max: { sequence: true }, _count: true }),
      tx.pointReservation.aggregate({ where: { userId: account.userId, state: 'pending' }, _sum: { amount: true } }),
    ]);
    if ((entries._sum.delta ?? 0n) !== account.balance || (entries._max.sequence ?? 0n) !== account.sequence || BigInt(entries._count) !== account.sequence ||
      (reservations._sum.amount ?? 0n) !== account.reserved || account.reserved < 0n || account.balance < account.reserved) {
      this.logger.warn('ENGAGEMENT_RECONCILIATION_FAILED');
      throw new ServiceUnavailableException('积分账户需要核对');
    }
  }

  private async account(tx: Prisma.TransactionClient, userId: string) {
    // Every writer holds the user lock first, including source writes and recovery.
    const value = await tx.pointsAccount.upsert({ where: { userId }, create: { userId }, update: {} });
    await this.reconcile(tx, value);
    return value;
  }

  private async append(tx: Prisma.TransactionClient, account: PointsAccount, reason: string, day: string, rewardKey: string, delta: bigint, now: Date) {
    const existing = await tx.pointEntry.findUnique({ where: { userId_rewardKey: { userId: account.userId, rewardKey } } });
    if (existing) return existing;
    const balance = account.balance + delta;
    if (balance < account.reserved || balance > MAX_POINTS || account.version >= 2147483647 || account.sequence >= MAX_POINTS) throw new ServiceUnavailableException('积分账户需要核对');
    const entry = await tx.pointEntry.create({ data: { id: engagementId(), userId: account.userId, rewardKey,
      reason, businessDay: dayDate(day), rulesVersion: RULES, delta, balanceAfter: balance,
      sequence: account.sequence + 1n, createdAt: now } });
    Object.assign(account, await tx.pointsAccount.update({ where: { userId: account.userId }, data: {
      balance, sequence: { increment: 1 }, version: { increment: 1 }, reserved: account.reserved,
    } }));
    return entry;
  }

  async campusExchangeAvailable(tx: Prisma.TransactionClient): Promise<boolean> {
    try {
      return (await this.active(tx)).canAppend;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) return false;
      throw error;
    }
  }

  /** The caller holds the user and campus locks and checks availability in this transaction. */
  async grantCampusExchange(tx: Prisma.TransactionClient, exchange: {
    userId: string; id: string; points: number; now: Date;
  }): Promise<void> {
    if (!Number.isSafeInteger(exchange.points) || exchange.points <= 0) throw new ServiceUnavailableException();
    const account = await this.account(tx, exchange.userId);
    const sequence = account.sequence;
    await this.append(tx, account, 'campus_exchange', businessDay(exchange.now),
      `campus-exchange:${exchange.id}`, BigInt(exchange.points), exchange.now);
    // A pre-existing identity cannot be paired with a new debit, even if its data matches.
    if (account.sequence === sequence) throw new ServiceUnavailableException();
  }

  /** Called under the same user lock as other point writers. */
  async grantCampusSeason(tx: Prisma.TransactionClient, reward: {
    userId: string; season: string; points: number; now: Date;
  }): Promise<Date | null> {
    if (!(await this.campusExchangeAvailable(tx))) return null;
    const account = await this.account(tx, reward.userId);
    const delta = BigInt(reward.points);
    // A full account can still use the campus. Retry delivery after it spends points.
    if (account.balance + delta > MAX_POINTS || account.version >= 2147483647 || account.sequence >= MAX_POINTS) return null;
    const entry = await this.append(tx, account, 'campus_season', businessDay(reward.now),
      `campus-season:${reward.season}`, delta, reward.now);
    if (entry.delta !== delta || entry.reason !== 'campus_season') throw new ServiceUnavailableException();
    return entry.createdAt;
  }

  summary(identity: Identity) {
    return this.transaction(identity, async tx => {
      const { now, startedAt } = await this.active(tx), day = businessDay(now);
      const date = dayDate(day);
      const recordEnabled = recordTaskEnabled(day);
      const account = await tx.pointsAccount.findUnique({ where: { userId: identity.userId } });
      await this.reconcile(tx, account ?? { userId: identity.userId, balance: 0n, reserved: 0n, sequence: 0n, version: 0 });
      const [rewards, pending, days, pendingRecord] = await Promise.all([
        tx.pointEntry.findMany({ where: { userId: identity.userId, businessDay: date, reason: { in: ['checkin', 'import', 'record', 'ai'] } }, select: { reason: true } }),
        recordEnabled ? 0 : tx.engagementEvent.count({ where: { userId: identity.userId, kind: 'import', businessDay: date, processedAt: null } }),
        tx.activityDay.findMany({ where: { userId: identity.userId, businessDay: { lte: date } }, orderBy: { businessDay: 'desc' } }),
        recordEnabled ? tx.engagementEvent.count({ where: { userId: identity.userId, kind: 'record', businessDay: date, processedAt: null } }) : 0,
      ]);
      const complete = new Set(rewards.map(item => item.reason));
      return { businessDay: day, serverNow: now.toISOString(), nextResetAt: nextReset(day), rulesVersion: RULES,
        trackingStartedOn: businessDay(startedAt),
        account: { balance: (account?.balance ?? 0n).toString(), reserved: (account?.reserved ?? 0n).toString(),
          available: ((account?.balance ?? 0n) - (account?.reserved ?? 0n)).toString(), version: account?.version ?? 0 },
        tasks: (['import', 'ai', 'checkin'] as const).map(kind => ({ kind, reward: REWARD.toString(),
          state: complete.has(kind) ? 'completed' : kind === 'import' && pending > 0 ? 'pending' : 'incomplete' })),
        ...(recordEnabled && { recordTask: { kind: 'record', reward: REWARD.toString(),
          state: complete.has('record') ? 'completed' : pendingRecord > 0 ? 'pending' : 'incomplete' } }),
        streak: { currentDays: currentStreak(days.map(item => dayText(item.businessDay)), day), lastActivityDay: days[0] ? dayText(days[0].businessDay) : null },
      };
    }, true);
  }

  /** #111: read the durable result of this batch, never infer it from today's summary. */
  importReward(identity: Identity, batchId: string) {
    return this.transaction(identity, async tx => {
      await this.active(tx);
      const batch = await tx.importBatch.findFirst({ where: { id: batchId, userId: identity.userId, state: 'confirmed' }, select: { id: true } });
      if (!batch) throw new NotFoundException();
      const event = await tx.engagementEvent.findUnique({ where: { userId_kind_sourceId: { userId: identity.userId, kind: 'import', sourceId: batchId } } });
      const base = { batchId, businessDay: event ? dayText(event.businessDay) : null, rulesVersion: event?.rulesVersion ?? null };
      const unavailable = { ...base, state: 'unavailable', reward: null, rewardEntryId: null };
      // Old confirmations and old consumers have no attribution evidence. No backfill or guessed winner.
      if (!event) return unavailable;
      if (!event.processedAt) return { ...base, state: 'pending', reward: null, rewardEntryId: null };
      const raw = event.rewardResult;
      if (!raw || Array.isArray(raw) || typeof raw !== 'object') return unavailable;
      const result = raw as Record<string, unknown>;
      if (Object.keys(result).sort().join(',') !== 'granted,reward,rewardEntryId' || typeof result['granted'] !== 'boolean') return unavailable;
      if (!result['granted']) {
        if (result['reward'] !== '0' || result['rewardEntryId'] !== null) return unavailable;
        return { ...base, state: 'not_granted', reward: '0', rewardEntryId: null };
      }
      if (typeof result['reward'] !== 'string' || !/^[1-9][0-9]{0,18}$/.test(result['reward']) || BigInt(result['reward']) > MAX_POINTS ||
        typeof result['rewardEntryId'] !== 'string' || !/^[a-f0-9]{32}$/.test(result['rewardEntryId'])) return unavailable;
      const entry = await tx.pointEntry.findFirst({ where: { id: result['rewardEntryId'], userId: identity.userId,
        reason: 'import', rewardKey: `import:${base.businessDay}`, businessDay: event.businessDay, rulesVersion: event.rulesVersion } });
      if (!entry || entry.delta.toString() !== result['reward']) return unavailable;
      return { ...base, state: 'granted', reward: result['reward'], rewardEntryId: entry.id };
    }, true);
  }

  checkIn(identity: Identity, key: string, input: { businessDay: string; rulesVersion: string }) {
    return this.transaction(identity, async tx => {
      if (process.env['ENGAGEMENT_CHECK_INS_ENABLED'] === 'false') throw new ServiceUnavailableException();
      const { now } = await this.active(tx);
      const userId = identity.userId, keyHash = sha256(key), fingerprint = sha256(JSON.stringify(['checkin:v1', input.businessDay, input.rulesVersion]));
      const previous = await tx.pointRequest.findUnique({ where: { userId_keyHash: { userId, keyHash } } });
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw conflict('IDEMPOTENCY_CONFLICT', '请求标识与原签到不一致');
        const result = previous.result as Record<string, unknown> | null;
        const entry = await tx.pointEntry.findUnique({ where: { userId_rewardKey: { userId, rewardKey: `checkin:${input.businessDay}` } } });
        if (!result || Array.isArray(result) || Object.keys(result).sort().join(',') !== 'businessDay,checkInId,granted,reward,rewardEntryId,rulesVersion' ||
          result['businessDay'] !== input.businessDay || result['rulesVersion'] !== input.rulesVersion || typeof result['granted'] !== 'boolean' ||
          result['reward'] !== (result['granted'] ? REWARD.toString() : '0') || !entry || entry.reason !== 'checkin' || entry.delta !== REWARD ||
          result['checkInId'] !== entry.id || result['rewardEntryId'] !== entry.id || entry.rulesVersion !== input.rulesVersion) {
          throw conflict('IDEMPOTENCY_RESULT_UNAVAILABLE', '原签到结果需要核对，请查看积分流水');
        }
        return previous.result;
      }
      if (input.businessDay !== businessDay(now)) throw conflict('BUSINESS_DAY_CHANGED', '日期已变化，请刷新后重新签到');
      if (input.rulesVersion !== RULES) throw conflict('POINTS_RULES_CHANGED', '积分规则已变化，请刷新后重试');
      const account = await this.account(tx, userId), rewardKey = `checkin:${input.businessDay}`;
      const prior = await tx.pointEntry.findUnique({ where: { userId_rewardKey: { userId, rewardKey } } });
      const entry = prior ?? await this.append(tx, account, 'checkin', input.businessDay, rewardKey, REWARD, now);
      const result = { businessDay: input.businessDay, rulesVersion: RULES, checkInId: entry.id,
        rewardEntryId: entry.id, granted: !prior, reward: prior ? '0' : REWARD.toString() };
      await tx.pointRequest.create({ data: { userId, keyHash, fingerprint, result } });
      return result;
    });
  }

  private encode(userId: string, value: Cursor): string {
    const keyId = this.keys.config.activeKeyId;
    const body = Buffer.from(JSON.stringify({ keyId, ...value })).toString('base64url');
    return `${body}.${this.keys.digest(keyId, 'request', ['engagement-cursor:v1', userId, body])}`;
  }

  private decode(userId: string, cursor: string): Cursor {
    try {
      if (cursor.length > 1024 || !/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(cursor)) throw invalidEngagement();
      const [body, signature] = cursor.split('.');
      const value = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as Cursor & { keyId: string };
      if (typeof value.keyId !== 'string' || !this.keys.config.keys.has(value.keyId) ||
        !equalDigest(this.keys.digest(value.keyId, 'request', ['engagement-cursor:v1', userId, body]), signature!) ||
        !Number.isInteger(value.snapshot.accountVersion) || value.snapshot.accountVersion < 0 ||
        !/^(0|[1-9][0-9]{0,18})$/.test(value.snapshot.balance) || BigInt(value.snapshot.balance) > MAX_POINTS ||
        !/^(0|[1-9][0-9]{0,18})$/.test(value.snapshot.lastSequence) || BigInt(value.snapshot.lastSequence) > MAX_POINTS ||
        !/^[1-9][0-9]{0,18}$/.test(value.last) || BigInt(value.last) > BigInt(value.snapshot.lastSequence)) throw invalidEngagement();
      return value;
    } catch { throw invalidEngagement(); }
  }

  entries(identity: Identity, limit: number, cursor?: string, includeCampusSeason = false) {
    const position = cursor === undefined ? undefined : this.decode(identity.userId, cursor);
    return this.transaction(identity, async tx => {
      await this.active(tx);
      const account = await tx.pointsAccount.findUnique({ where: { userId: identity.userId } });
      const snapshot = position?.snapshot ?? { accountVersion: account?.version ?? 0,
        balance: (account?.balance ?? 0n).toString(), lastSequence: (account?.sequence ?? 0n).toString() };
      await this.reconcile(tx, account ?? { userId: identity.userId, balance: 0n, reserved: 0n, sequence: 0n, version: 0 });
      const rows = await tx.pointEntry.findMany({ where: { userId: identity.userId, sequence: {
        lte: BigInt(snapshot.lastSequence), ...(position ? { lt: BigInt(position.last) } : {}),
      }, ...(!includeCampusSeason && { reason: { not: 'campus_season' } }) }, orderBy: { sequence: 'desc' }, take: limit + 1 });
      const items = rows.slice(0, limit).map(row => ({ id: row.id, sequence: row.sequence.toString(),
        businessDay: dayText(row.businessDay), createdAt: row.createdAt.toISOString(),
        reason: row.reason === 'record' ? 'import' : row.reason,
        delta: row.delta.toString(), balanceAfter: row.balanceAfter.toString(),
        ...(row.reason === 'ai_cost' && { aiPurpose: row.rewardKey.startsWith('ai_classification_cost:') ? 'classification' : 'question' }),
        ...(row.reason === 'record' && { taskPurpose: 'record' }) }));
      return { items, snapshot, nextCursor: rows.length > limit ? this.encode(identity.userId, { snapshot, last: items.at(-1)!.sequence }) : null };
    }, true);
  }

  /** Internal #110 entry retained for existing callers. */
  reserveAnswer(identity: Identity, operationId: string) {
    if (!/^[a-f0-9]{32}$/.test(operationId)) throw invalidEngagement();
    return this.transaction(identity, async tx => {
      const reservation = await this.reserve(tx, identity.userId, operationId, REWARD, REWARD);
      if (reservation === 'insufficient') throw conflict('POINTS_INSUFFICIENT', '积分不足，请先完成今日任务');
      if (reservation === 'deadline') throw new ServiceUnavailableException();
      return reservation;
    });
  }

  async hasQuestionMinimum(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
    const account = await tx.pointsAccount.findUnique({ where: { userId }, select: { balance: true, reserved: true } });
    return account !== null && account.balance - account.reserved >= QUESTION_MINIMUM;
  }

  /** #147: first classification admission uses the existing reservation/account invariants. Caller holds the user lock. */
  reserveClassification(tx: Prisma.TransactionClient, userId: string, batchId: string, deadline: Date) {
    return this.reserve(tx, userId, batchId, 50n, 50n, deadline);
  }

  /** Later classification batches have no question/first-batch minimum. Caller holds the user lock. */
  async reserveNextClassification(tx: Prisma.TransactionClient, userId: string, batchId: string, deadline: Date) {
    const account = await this.account(tx, userId);
    const available = account.balance - account.reserved;
    return this.reserve(tx, userId, batchId, available < 50n ? available : 50n, 1n, deadline);
  }

  async hasClassificationReservation(tx: Prisma.TransactionClient, userId: string, batchId: string) {
    await this.active(tx);
    const row = await tx.pointReservation.findUnique({ where: { userId_operationId: { userId, operationId: batchId } } });
    return !!row && row.state === 'pending' && row.amount > 0n && row.expiresAt > await this.clock(tx);
  }

  /** Called under the same user lock and transaction that grants model sending. */
  async reserveQuestion(tx: Prisma.TransactionClient, userId: string, operationId: string, estimate: bigint, deadline: Date) {
    const reservation = await this.reserve(tx, userId, operationId, estimate > 0n ? estimate : 1n, QUESTION_MINIMUM, deadline);
    if (typeof reservation === 'string') return reservation;
    if (!reservation.created || reservation.state !== 'pending') throw new ServiceUnavailableException();
    return 'reserved' as const;
  }

  private async reserve(tx: Prisma.TransactionClient, userId: string, operationId: string, amount: bigint,
    minimum: bigint, deadline?: Date) {
    if (process.env['ENGAGEMENT_RESERVATIONS_ENABLED'] === 'false') throw new ServiceUnavailableException();
    const { now } = await this.active(tx);
    const expiresAt = new Date(Math.min(now.getTime() + 120000, deadline?.getTime() ?? Infinity));
    if (expiresAt <= now) return 'deadline' as const;
    const prior = await tx.pointReservation.findUnique({ where: { userId_operationId: { userId, operationId } } });
    if (prior) {
      const expired = prior.state === 'pending' && prior.expiresAt <= now;
      if (expired) await this.release(tx, userId, operationId);
      return { created: false, state: expired ? 'released' : prior.state, expiresAt: prior.expiresAt.toISOString(), amount: prior.amount.toString() };
    }
    const account = await this.account(tx, userId);
    const available = account.balance - account.reserved;
    if (available < minimum || available < amount) return 'insufficient' as const;
    if (account.version >= 2147483647) throw new ServiceUnavailableException();
    const row = await tx.pointReservation.create({ data: { userId, operationId, businessDay: dayDate(businessDay(now)),
      amount, rulesVersion: RULES, state: 'pending', expiresAt } });
    await tx.pointsAccount.update({ where: { userId }, data: { reserved: { increment: amount }, version: { increment: 1 } } });
    return { created: true, state: row.state, expiresAt: row.expiresAt.toISOString(), amount: row.amount.toString() };
  }

  async settleAnswer(tx: Prisma.TransactionClient, identity: Identity, operationId: string) {
    if (!/^[a-f0-9]{32}$/.test(operationId)) throw invalidEngagement();
    await this.sessions.authorizeWrite(tx, identity);
    await this.settleQuestion(tx, identity.userId, operationId, undefined, true);
  }

  /** The caller persists the checked answer and this receipt in the same transaction. */
  async settleQuestion(tx: Prisma.TransactionClient, userId: string, operationId: string, quote: bigint | undefined,
    grantReward: boolean) {
    return this.settleModel(tx, userId, operationId, quote, grantReward, 'ai_cost');
  }

  settleClassification(tx: Prisma.TransactionClient, userId: string, batchId: string, quote: bigint) {
    return this.settleModel(tx, userId, batchId, quote, false, 'ai_classification_cost');
  }

  private async settleModel(tx: Prisma.TransactionClient, userId: string, operationId: string, quote: bigint | undefined,
    grantReward: boolean, costKey: 'ai_cost' | 'ai_classification_cost') {
    const { now } = await this.active(tx);
    const key = { userId_operationId: { userId, operationId } };
    const row = await tx.pointReservation.findUnique({ where: key });
    if (!row || row.state === 'released' || (row.state === 'pending' && row.expiresAt <= now)) {
      throw conflict('POINTS_RESERVATION_EXPIRED', '问答额度已释放，请重新发起提问');
    }
    if (row.state === 'settled') return;
    if (row.rulesVersion !== RULES) throw new ServiceUnavailableException('积分规则暂不兼容');
    const account = await this.account(tx, userId);
    const originalVersion = account.version;
    account.reserved -= row.amount;
    const quoted = quote ?? row.amount;
    if (quoted < 0n || quoted > MAX_POINTS) throw new ServiceUnavailableException('问答积分报价需要核对');
    const available = account.balance - account.reserved;
    const charged = quoted < available ? quoted : available;
    const day = dayText(row.businessDay);
    if (charged > 0n) await this.append(tx, account, 'ai_cost', day, `${costKey}:${operationId}`, -charged, now);
    if (grantReward) await this.append(tx, account, 'ai', day, `ai:${day}`, REWARD, now);
    if (account.version === originalVersion) {
      if (originalVersion >= 2147483647) throw new ServiceUnavailableException();
      await tx.pointsAccount.update({ where: { userId }, data: { reserved: account.reserved, version: { increment: 1 } } });
    }
    await tx.pointReservation.update({ where: key, data: { state: 'settled' } });
    return { expiresAt: row.expiresAt, businessDay: day, quoted: quoted.toString(),
      charged: charged.toString(), covered: (quoted - charged).toString() };
  }

  async questionDeadlineReached(tx: Prisma.TransactionClient, deadline: Date): Promise<boolean> {
    return deadline <= await this.clock(tx);
  }

  releaseAnswer(identity: Identity, operationId: string) {
    if (!/^[a-f0-9]{32}$/.test(operationId)) throw invalidEngagement();
    return this.transaction(identity, tx => this.release(tx, identity.userId, operationId));
  }

  releaseQuestion(tx: Prisma.TransactionClient, userId: string, operationId: string) {
    return this.release(tx, userId, operationId);
  }

  private async release(tx: Prisma.TransactionClient, userId: string, operationId: string) {
    const row = await tx.pointReservation.findUnique({ where: { userId_operationId: { userId, operationId } } });
    if (!row || row.state !== 'pending') return;
    const account = await this.account(tx, userId);
    if (account.version >= 2147483647) throw new ServiceUnavailableException();
    await tx.pointReservation.update({ where: { userId_operationId: { userId, operationId } }, data: { state: 'released' } });
    await tx.pointsAccount.update({ where: { userId }, data: { reserved: { decrement: row.amount }, version: { increment: 1 } } });
  }

  /** Bounded durable recovery; lifecycle worker and integration tests share this entry. */
  async sweep() {
    const events = process.env['ENGAGEMENT_CONSUMER_ENABLED'] === 'false' ? []
      : await this.prisma.engagementEvent.findMany({
        where: { processedAt: null, nextAttemptAt: { lte: await databaseNow(this.prisma) } },
        orderBy: { createdAt: 'asc' }, take: 50,
      });
    for (const event of events) {
      try { await this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${event.userId} FOR UPDATE`;
        const current = await tx.engagementEvent.findUnique({ where: { id: event.id } });
        if (!current || current.processedAt) return;
        if (!['ledger', 'import', 'record'].includes(current.kind)) throw new ServiceUnavailableException('任务事件类型不兼容');
        if (current.rulesVersion !== RULES) throw new ServiceUnavailableException('积分规则暂不兼容');
        const { now } = await this.active(tx, true), account = await this.account(tx, event.userId);
        let rewardResult: Prisma.InputJsonObject | undefined;
        if (current.kind === 'record') {
          const day = dayText(current.businessDay);
          await this.append(tx, account, 'record', day, `import:${day}`, REWARD, now);
          await tx.engagementEvent.update({ where: { id: event.id }, data: { processedAt: now } });
          return;
        }
        if (current.kind === 'import') {
          const day = dayText(current.businessDay), rewardKey = `import:${day}`;
          const marker = current.rewardResult;
          if (marker !== null && (typeof marker !== 'object' || Array.isArray(marker) || Object.keys(marker).join(',') !== 'eligible' || typeof marker['eligible'] !== 'boolean')) {
            throw new ServiceUnavailableException('批次奖励资格需要核对');
          }
          const eligible = marker === null || (marker as { eligible: boolean }).eligible;
          const prior = await tx.pointEntry.findUnique({ where: { userId_rewardKey: { userId: current.userId, rewardKey } } });
          const entry = eligible ? await this.append(tx, account, 'import', day, rewardKey, REWARD, now) : undefined;
          // Legacy source events lack first-batch evidence. Continue daily reward
          // processing but leave attribution unknown instead of backfilling a guess.
          if (marker !== null) rewardResult = { granted: !!entry && !prior, reward: entry && !prior ? entry.delta.toString() : '0', rewardEntryId: entry && !prior ? entry.id : null };
        }
        const days = await tx.activityDay.findMany({ where: { userId: event.userId }, orderBy: { businessDay: 'asc' } });
        if (days.some(day => day.rulesVersion !== RULES)) throw new ServiceUnavailableException('积分规则暂不兼容');
        for (const day of streakMilestones(days.map(item => dayText(item.businessDay)))) await this.append(tx, account, 'streak', day, `streak:${day}`, REWARD, now);
        await tx.engagementEvent.update({ where: { id: event.id }, data: { processedAt: now, ...(rewardResult ? { rewardResult } : {}) } });
      }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
      } catch (error) {
        const reason = error instanceof Prisma.PrismaClientKnownRequestError && /^P[0-9]{4}$/.test(error.code) ? error.code
          : error instanceof HttpException ? `HTTP_${error.getStatus()}` : 'UNKNOWN';
        this.logger.warn(`ENGAGEMENT_EVENT_RETRY_PENDING reason=${reason}`);
        // A poison event must not starve other accounts or reservation recovery.
        await this.prisma.$executeRaw`
          UPDATE engagement_events SET next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL 60 SECOND
          WHERE id = ${event.id} AND processed_at IS NULL
        `.catch(() => { this.logger.warn('ENGAGEMENT_RETRY_SCHEDULE_FAILED'); });
      }
    }
    // Walk a stable total order across rounds, including failed rows. A corrupt
    // first page must not monopolize recovery; restart merely restarts one pass.
    // Freeze the pass deadline so new expirations cannot postpone old retries
    // indefinitely under sustained traffic.
    if (!this.reservationCutoff) {
      const [row] = await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
      if (!(row?.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new ServiceUnavailableException();
      this.reservationCutoff = row.now;
    }
    const cursor = this.reservationCursor;
    const reservations = await this.prisma.$queryRaw<Array<{ expires_at: Date; user_id: string; operation_id: string }>>`
      SELECT expires_at, user_id, operation_id FROM point_reservations WHERE state = 'pending' AND expires_at <= ${this.reservationCutoff}
      ${cursor ? Prisma.sql`AND (expires_at, user_id, operation_id) > (${cursor.expires_at}, ${cursor.user_id}, ${cursor.operation_id})` : Prisma.empty}
      ORDER BY expires_at, user_id, operation_id LIMIT 50`;
    this.reservationCursor = reservations.at(-1);
    if (reservations.length === 0) this.reservationCutoff = undefined;
    for (const row of reservations) { try { await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${row.user_id} FOR UPDATE`;
      await this.release(tx, row.user_id, row.operation_id);
    }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    } catch { this.logger.warn('ENGAGEMENT_RESERVATION_RECOVERY_FAILED'); } }
    const [backlog] = await this.prisma.$queryRaw<Array<{ n: bigint; oldest_seconds: bigint }>>`
      SELECT COUNT(*) AS n, COALESCE(TIMESTAMPDIFF(SECOND, MIN(created_at), UTC_TIMESTAMP(3)), 0) AS oldest_seconds
      FROM engagement_events WHERE processed_at IS NULL`;
    if (backlog && backlog.n > 0n) {
      const message = `count=${backlog.n} oldest_seconds=${backlog.oldest_seconds}`;
      if (backlog.oldest_seconds > 300n) this.logger.warn(`ENGAGEMENT_BACKLOG_OVER_5_MINUTES ${message}`);
      else this.logger.log(`ENGAGEMENT_BACKLOG ${message}`);
    }
  }
}
