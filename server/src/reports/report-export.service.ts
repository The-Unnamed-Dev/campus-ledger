import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { Identity } from '../auth/session.service.js';
import { SessionService } from '../auth/session.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  reportLimitExceeded, reportRateLimited, reportUnavailable,
} from './report-errors.js';
import { ReportGenerationError, ReportGenerator } from './report-generator.js';
import { REPORT_CONTENT_TYPES, REPORT_LIMITS, reportFilename } from './report-model.js';
import type { ReportQuery } from './report-query.js';
import { ReportSlots } from './report-slots.js';
import { ReportSource } from './report-source.js';

export interface PreparedReport {
  bytes: Buffer;
  filename: string;
  contentType: string;
}

export type DeliverReport = (file: PreparedReport, deadline: number) => Promise<void>;

@Injectable()
export class ReportExportService {
  private readonly logger = new Logger(ReportExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly source: ReportSource,
    private readonly slots: ReportSlots,
    private readonly generator: ReportGenerator,
  ) {}

  /**
   * Holds one capacity slot from snapshot through transmission. Anything that
   * fails before the first byte is thrown to the global JSON error outlet; a
   * client disconnect silently stops the remaining stages.
   */
  async export(
    identity: Identity,
    query: ReportQuery,
    deliver: DeliverReport,
    signal: AbortSignal,
  ): Promise<void> {
    const release = this.slots.tryAcquire(identity.userId);
    if (!release) throw reportRateLimited();
    const started = Date.now();
    const deadline = started + REPORT_LIMITS.totalMs;

    try {
      const model = await this.source.snapshot(identity, query);
      if (signal.aborted) return;
      if (Date.now() >= deadline) throw reportUnavailable();

      const bytes = await this.generator.generate(model, query.format, { signal, deadline });
      if (signal.aborted) return;

      // Recheck the same session in a short transaction immediately before the
      // first byte; a revoked session discards the completed file.
      await this.recheck(identity);
      if (signal.aborted) return;
      if (Date.now() >= deadline) throw reportUnavailable();

      await deliver({
        bytes,
        filename: reportFilename(query),
        contentType: REPORT_CONTENT_TYPES[query.format],
      }, deadline);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ReportGenerationError) {
        if (error.code === 'REPORT_CANCELLED') return;
        if (error.code === 'REPORT_LIMIT_EXCEEDED') {
          this.logger.warn(`REPORT_EXPORT_FAILED stage=limit durationMs=${Date.now() - started}`);
          throw reportLimitExceeded();
        }
        this.logger.warn(`REPORT_EXPORT_FAILED stage=generation code=${error.code} durationMs=${Date.now() - started}`);
        throw reportUnavailable();
      }
      if (error instanceof HttpException) throw error;
      this.logger.warn(
        `REPORT_EXPORT_FAILED stage=export category=${error instanceof Error ? error.name : 'UNKNOWN'} ` +
        `durationMs=${Date.now() - started}`,
      );
      throw reportUnavailable();
    } finally {
      release();
    }
  }

  private async recheck(identity: Identity): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.sessions.authorizeWrite(tx, identity);
      }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw reportUnavailable();
    }
  }
}
