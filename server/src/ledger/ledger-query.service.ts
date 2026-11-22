import { HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AUTH_CONFIG, type AuthConfig } from '../auth/auth-config.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { LedgerEntryResult } from './ledger-store.js';
import type { InstallmentPeriod } from './installment.js';
import type { LedgerScene, LedgerSource } from './create-entry.dto.js';
import { presentCategoryShare, type CategoryShareQuery, type CategoryShareRow } from './category-share.js';
import { presentStatistics, type StatisticsPeriod, type StatisticsRow } from './ledger-statistics.js';
import { formatLedgerTotals, ledgerSumColumns, type LedgerMinorSums } from './ledger-totals.js';
import { formatMinorAmount } from './money.js';
import { decodeLedgerCursor, encodeLedgerCursor } from './query-cursor.js';
import type { LedgerQuery } from './query-entry.dto.js';
import { presentCalendar, type CalendarQuery, type CalendarRow } from './ledger-calendar.js';
import { validLedgerReceiptFields } from './prisma-ledger.store.js';

interface QueryRow {
  id: string; amountMinor: string; direction: 'income' | 'expense'; categoryId: string | null;
  scene: string | null; source: string;
  occurredOn: string; merchant: string | null; note: string | null; version: number; createdAt: string; updatedAt: string;
  batchId: string | null; periodIndex: number | null; periodCount: number | null;
}
export interface LedgerQueryEntry extends LedgerEntryResult {
  installment: InstallmentPeriod | null;
}
export interface LedgerPage {
  items: LedgerQueryEntry[];
  nextCursor: string | null;
  totalCount: number;
  totals: { income: string; expense: string; balance: string };
}

const columns = Prisma.sql`e.id, CAST(e.amount_minor AS CHAR) AS amountMinor, e.direction, e.category_id AS categoryId,
  e.scene, e.source,
  CAST(e.occurred_on AS CHAR) AS occurredOn, e.merchant, e.note, e.version,
  DATE_FORMAT(e.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
  DATE_FORMAT(e.updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS updatedAt,
  p.batch_id AS batchId, p.period_index AS periodIndex, p.period_count AS periodCount`;

const withInstallments = Prisma.sql`ledger_entries e LEFT JOIN ledger_installment_periods p
  ON p.user_id = e.user_id AND p.original_entry_id = e.id`;

function present(row: QueryRow): LedgerQueryEntry {
  // 查询侧同样拒绝损坏的列值，由 read() 统一转 503，不能把非法枚举当成功响应返回。
  if (!validLedgerReceiptFields(row.scene, row.source)) throw new Error('账目列值异常');
  return { id: row.id, amount: formatMinorAmount(BigInt(row.amountMinor)), direction: row.direction,
    categoryId: row.categoryId, scene: row.scene as LedgerScene | null, source: row.source as LedgerSource,
    occurredOn: row.occurredOn, merchant: row.merchant ?? null,
    note: row.note, version: row.version,
    createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
    installment: row.batchId && row.periodIndex !== null && row.periodCount !== null
      ? { batchId: row.batchId, periodIndex: row.periodIndex, periodCount: row.periodCount } : null };
}

function filters(ownerId: string, query: LedgerQuery): Prisma.Sql {
  const clauses = [Prisma.sql`e.user_id = ${ownerId}`];
  if (query.from !== undefined) clauses.push(Prisma.sql`occurred_on >= ${query.from}`);
  if (query.to !== undefined) clauses.push(Prisma.sql`occurred_on < ${query.to}`);
  if (query.direction !== undefined) clauses.push(Prisma.sql`direction = ${query.direction}`);
  if (query.categoryId === null) clauses.push(Prisma.sql`category_id IS NULL`);
  else if (query.categoryId !== undefined) clauses.push(Prisma.sql`category_id = ${query.categoryId}`);
  return Prisma.join(clauses, ' AND ');
}

@Injectable()
export class LedgerQueryService {
  private readonly logger = new Logger(LedgerQueryService.name);
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig) {}

  private async read<T>(identity: Identity, work: (tx: Prisma.TransactionClient) => Promise<T>,
    mode: 'read' | 'write' = 'write'): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Recheck the current user/session before the first consistent read.
        // Aggregates that can wait on the database use read-only authorization so a
        // slow query never holds the account lock needed by auth, logout or writes
        // (Spec 07 §6.2, Spec 08 §6.4). Everything else keeps the existing lock order.
        if (mode === 'read') await this.sessions.authorizeRead(tx, identity);
        else await this.sessions.authorizeWrite(tx, identity);
        return work(tx);
      }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      this.logger.warn(`账单查询失败（code=${typeof code === 'string' && /^P\d{4}$/.test(code) ? code : 'UNKNOWN'}）`);
      throw new ServiceUnavailableException('账单查询暂时不可用，请稍后重试');
    }
  }

  detail(identity: Identity, id: string): Promise<LedgerQueryEntry> {
    return this.read(identity, async (tx) => {
      const rows = await tx.$queryRaw<QueryRow[]>(Prisma.sql`SELECT /*+ MAX_EXECUTION_TIME(4000) */ ${columns}
        FROM ${withInstallments} WHERE e.user_id = ${identity.userId} AND e.id = ${id} LIMIT 1`);
      if (!rows[0]) throw new NotFoundException('账单不存在');
      return present(rows[0]);
    });
  }

  statistics(identity: Identity, period: StatisticsPeriod) {
    const bucket = period.granularity === 'day'
      ? Prisma.sql`CAST(occurred_on AS CHAR)`
      : Prisma.sql`DATE_FORMAT(occurred_on, '%Y-%m')`;
    return this.read(identity, async (tx) => {
      // Use DATE directly, with an inclusive last day even at 9999-12-31.
      const rows = await tx.$queryRaw<StatisticsRow[]>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(4000) */ ${bucket} AS bucket, ${ledgerSumColumns}
        FROM ledger_entries
        WHERE user_id = ${identity.userId} AND occurred_on >= ${period.start} AND occurred_on <= ${period.endInclusive}
        GROUP BY bucket`);
      return presentStatistics(period, rows);
    });
  }

  calendar(identity: Identity, query: CalendarQuery) {
    const clauses = [Prisma.sql`user_id = ${identity.userId}`, Prisma.sql`occurred_on >= ${query.bounds.start}`];
    clauses.push(query.bounds.endExclusive !== undefined
      ? Prisma.sql`occurred_on < ${query.bounds.endExclusive}` : Prisma.sql`occurred_on <= ${query.bounds.endInclusive}`);
    if (query.from !== undefined) clauses.push(Prisma.sql`occurred_on >= ${query.from}`);
    if (query.to !== undefined) clauses.push(Prisma.sql`occurred_on < ${query.to}`);
    if (query.direction !== undefined) clauses.push(Prisma.sql`direction = ${query.direction}`);
    return this.read(identity, async (tx) => {
      // Even a disjoint range uses the authorized database path: an outage must not look like a successful empty month.
      const rows = await tx.$queryRaw<CalendarRow[]>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(4000) */ CAST(occurred_on AS CHAR) AS date, ${ledgerSumColumns}
        FROM ledger_entries WHERE ${Prisma.join(clauses, ' AND ')}
        GROUP BY occurred_on`);
      return presentCalendar(query, rows);
    }, 'read');
  }

  categoryShare(identity: Identity, query: CategoryShareQuery) {
    return this.read(identity, async (tx) => {
      // Group by category id, never by name. The join repeats user and direction so a
      // category row can only match the owner's own category of the same direction.
      const rows = await tx.$queryRaw<CategoryShareRow[]>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(4000) */
          CAST(e.category_id AS CHAR) AS categoryId, c.name AS name,
          CAST(SUM(e.amount_minor) AS CHAR) AS amountMinor
        FROM ledger_entries e
        LEFT JOIN categories c
          ON c.id = e.category_id AND c.user_id = e.user_id AND c.direction = e.direction
        WHERE e.user_id = ${identity.userId}
          AND e.direction = ${query.direction}
          AND e.occurred_on >= ${query.start}
          AND e.occurred_on <= ${query.endInclusive}
        GROUP BY e.category_id, c.name
        ORDER BY SUM(e.amount_minor) DESC, e.category_id ASC`);
      return presentCategoryShare(query, rows);
    }, 'read');
  }

  list(identity: Identity, query: LedgerQuery): Promise<LedgerPage> {
    const position = decodeLedgerCursor(this.config, identity.userId, query);
    const where = filters(identity.userId, query);
    const after = position === undefined ? Prisma.empty : Prisma.sql` AND
      (e.occurred_on < ${position.occurredOn} OR (e.occurred_on = ${position.occurredOn} AND e.id < ${position.id}))`;
    return this.read(identity, async (tx) => {
      // 三条查询共享 5000ms 事务预算，各自语句上限 1500ms（3 × 1500 < 5000）。
      const rows = await tx.$queryRaw<QueryRow[]>(Prisma.sql`SELECT /*+ MAX_EXECUTION_TIME(1500) */ ${columns}
        FROM ${withInstallments} WHERE ${where}${after} ORDER BY e.occurred_on DESC, e.id DESC LIMIT ${query.limit + 1}`);
      // Intentionally omit the cursor predicate: totals and totalCount cover the entire filtered set.
      const sums = await tx.$queryRaw<LedgerMinorSums[]>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(1500) */ ${ledgerSumColumns}
        FROM ledger_entries e WHERE ${where}`);
      const counts = await tx.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(1500) */ COUNT(*) AS total
        FROM ledger_entries e WHERE ${where}`);
      if (!sums[0]) throw new Error('Missing ledger aggregate result');
      if (!counts[0]) throw new Error('Missing ledger count result');
      const income = BigInt(sums[0].incomeMinor), expense = BigInt(sums[0].expenseMinor);
      const items = rows.slice(0, query.limit).map(present);
      const last = items.at(-1);
      const nextCursor = rows.length > query.limit && last !== undefined
        ? encodeLedgerCursor(this.config, identity.userId, query, last) : null;
      return { items, nextCursor, totalCount: Number(counts[0].total), totals: formatLedgerTotals(income, expense) };
    });
  }
}
