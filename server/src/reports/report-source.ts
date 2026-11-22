import { HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Identity } from '../auth/session.service.js';
import { SessionService } from '../auth/session.service.js';
import { presentCategoryShare, type CategoryShareRow } from '../ledger/category-share.js';
import { presentStatistics, type StatisticsPeriod, type StatisticsRow } from '../ledger/ledger-statistics.js';
import { ledgerSumColumns } from '../ledger/ledger-totals.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { reportLimitExceeded } from './report-errors.js';
import {
  buildReportModel, REPORT_LIMITS, type ReportCategorySection, type ReportDirection, type ReportModel,
} from './report-model.js';
import type { ReportQuery } from './report-query.js';

interface CategoryAggregateRow {
  direction: string;
  categoryId: string | null;
  name: string | null;
  amountMinor: string;
}

const DIRECTIONS: readonly ReportDirection[] = ['income', 'expense'];

/**
 * One protected, bounded snapshot for the whole workbook. The summary/trend and
 * category aggregates run in the same REPEATABLE READ transaction, after the
 * existing user→session authorization check. File generation happens only after
 * this transaction has ended.
 */
@Injectable()
export class ReportSource {
  private readonly logger = new Logger(ReportSource.name);

  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService) {}

  async snapshot(identity: Identity, query: ReportQuery): Promise<ReportModel> {
    const started = Date.now();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.sessions.authorizeWrite(tx, identity);
        const generatedAt = new Date().toISOString();

        const bucket = query.granularity === 'day'
          ? Prisma.sql`CAST(occurred_on AS CHAR)`
          : Prisma.sql`DATE_FORMAT(occurred_on, '%Y-%m')`;
        const trendRows = await tx.$queryRaw<StatisticsRow[]>(Prisma.sql`
          SELECT /*+ MAX_EXECUTION_TIME(4000) */ ${bucket} AS bucket, ${ledgerSumColumns}
          FROM ledger_entries
          WHERE user_id = ${identity.userId}
            AND occurred_on >= ${query.start}
            AND occurred_on <= ${query.endInclusive}
          GROUP BY bucket`);

        // Both directions in one statement, including unclassified rows. The
        // join repeats owner and direction so a category can only match the
        // owner's own category of the same direction.
        const categoryRows = await tx.$queryRaw<CategoryAggregateRow[]>(Prisma.sql`
          SELECT /*+ MAX_EXECUTION_TIME(4000) */
            e.direction AS direction,
            CAST(e.category_id AS CHAR) AS categoryId,
            c.name AS name,
            CAST(SUM(e.amount_minor) AS CHAR) AS amountMinor
          FROM ledger_entries e
          LEFT JOIN categories c
            ON c.id = e.category_id AND c.user_id = e.user_id AND c.direction = e.direction
          WHERE e.user_id = ${identity.userId}
            AND e.occurred_on >= ${query.start}
            AND e.occurred_on <= ${query.endInclusive}
          GROUP BY e.direction, e.category_id, c.name
          ORDER BY e.direction ASC, SUM(e.amount_minor) DESC, e.category_id ASC
          LIMIT ${REPORT_LIMITS.categoryProbeRows}`);

        if (categoryRows.length > REPORT_LIMITS.categoryRows) throw reportLimitExceeded();

        const period: StatisticsPeriod = query.period === 'month'
          ? {
              period: 'month', year: query.year!, month: query.month!, granularity: 'day',
              start: query.start, endInclusive: query.endInclusive, buckets: query.buckets,
            }
          : query.period === 'year'
            ? {
                period: 'year', year: query.year!, granularity: 'month',
                start: query.start, endInclusive: query.endInclusive, buckets: query.buckets,
              }
            : {
                period: 'range', granularity: query.granularity,
                start: query.start, endInclusive: query.endInclusive, buckets: query.buckets,
              };
        const statistics = presentStatistics(period, trendRows);
        const sections = this.sections(query, categoryRows);
        return buildReportModel(query, generatedAt, statistics, sections);
      }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const category = typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
      this.logger.warn(
        `REPORT_SNAPSHOT_FAILED stage=snapshot ` +
        `category=${typeof category === 'string' && /^P\d{4}$/.test(category) ? category : 'UNKNOWN'} ` +
        `durationMs=${Date.now() - started}`,
      );
      throw new ServiceUnavailableException();
    }
  }

  private sections(query: ReportQuery, rows: CategoryAggregateRow[]): ReportCategorySection[] {
    const grouped = new Map<ReportDirection, CategoryShareRow[]>();
    for (const row of rows) {
      if (row.direction !== 'income' && row.direction !== 'expense') {
        throw new Error('Unexpected report category direction');
      }
      const direction = row.direction;
      const list = grouped.get(direction) ?? [];
      list.push({ categoryId: row.categoryId, name: row.name, amountMinor: row.amountMinor });
      grouped.set(direction, list);
    }

    const base = {
      period: query.period,
      year: query.year,
      ...(query.period === 'month' ? { month: query.month } : {}),
      start: query.start,
      endInclusive: query.endInclusive,
    };
    return DIRECTIONS.map((direction) => {
      const presented = presentCategoryShare(
        { ...base, direction },
        grouped.get(direction) ?? [],
      );
      return {
        direction,
        total: presented.total,
        categories: presented.categories.map((item) => ({
          name: item.name,
          amount: item.amount,
          shareBps: item.shareBps,
        })),
      };
    });
  }
}
