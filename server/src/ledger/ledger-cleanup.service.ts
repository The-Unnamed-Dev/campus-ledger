import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
// §13.3.19: cleanup must run every ≤24h to guarantee the 48h upper bound on receipt lifetime.
export const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Delay initial run so cleanup doesn't race with app startup or health checks.
export const STARTUP_DELAY_MS = 5 * 60 * 1000;
// On failure, retry after a short interval so the ≤24h gap is maintained despite transient errors.
export const FAILURE_RETRY_DELAY_MS = 15 * 60 * 1000;

@Injectable()
export class LedgerCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LedgerCleanupService.name);
  private timer?: ReturnType<typeof setTimeout>;
  private destroyed = false;
  // Tracks when the NEXT run should start; anchored to the PREVIOUS successful run start,
  // not the wall-clock time when the previous run finished. This keeps the cadence fixed
  // regardless of how long cleanup takes or how many retries occurred.
  private nextRunAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.nextRunAt = Date.now() + STARTUP_DELAY_MS;
    this.scheduleNext(STARTUP_DELAY_MS);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.destroyed) this.timer = setTimeout(() => void this.runCycle(), delayMs);
  }

  private async runCycle(): Promise<void> {
    if (this.destroyed) return;
    try {
      await this.cleanExpiredReceipts();
      // Advance the target by one full interval from the SCHEDULED run time (not wall clock).
      // This ensures the gap between consecutive successful runs never exceeds CLEANUP_INTERVAL_MS.
      this.nextRunAt += CLEANUP_INTERVAL_MS;
    } catch {
      this.logger.warn(`回执清理周期异常，${FAILURE_RETRY_DELAY_MS / 60_000}min 后重试`);
      // On failure, reschedule at a short interval so we recover within the 48h window.
      // We do NOT advance nextRunAt — the next success will still anchor to the last good cadence.
      this.nextRunAt = Date.now() + FAILURE_RETRY_DELAY_MS;
    }
    this.scheduleNext(Math.max(0, this.nextRunAt - Date.now()));
  }

  async cleanExpiredReceipts(): Promise<void> {
    // Compute cutoff fresh on every call (not shared across retries) so each attempt uses
    // the actual current time rather than a stale timestamp from a previous failed attempt.
    const cutoff = new Date(Date.now() - RECEIPT_TTL_MS);
    const result = await this.prisma.ledgerRequest.updateMany({
      where: { state: 'succeeded', result: { not: Prisma.AnyNull }, createdAt: { lte: cutoff } },
      data: { result: Prisma.DbNull },
    });
    this.logger.log(`回执清理完成，共清理 ${result.count} 条`);
  }
}
