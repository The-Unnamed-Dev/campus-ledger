import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

const HOUR_MS = 60 * 60 * 1000;

/** Spec 03 §7.2.6: complete create/edit receipts are kept for 24h after first commit. */
export const RECEIPT_TTL_MS = 24 * HOUR_MS;
/**
 * A receipt is cleared by the first successful run that starts at or after createdAt + TTL.
 * Running hourly leaves ~23h of failure budget before the 48h upper bound is reached, instead
 * of the zero budget a 24h cadence leaves (one failed run would already overshoot).
 */
export const CLEANUP_INTERVAL_MS = HOUR_MS;
/** Delay the first run so cleanup does not compete with startup and readiness checks. */
export const STARTUP_DELAY_MS = 5 * 60 * 1000;
/** Failures retry with doubling backoff, never waiting longer than the normal interval. */
export const FAILURE_RETRY_MIN_MS = 5 * 60 * 1000;
/** Once no run has completed for this long, every further failure raises the overdue alert. */
export const OVERDUE_AFTER_MS = 20 * HOUR_MS;
/** Each statement touches a bounded number of rows; each run a bounded number of statements. */
export const CLEANUP_BATCH_SIZE = 500;
export const CLEANUP_MAX_BATCHES = 200;
/** A run that hit the batch cap continues soon instead of waiting a full interval. */
export const CONTINUATION_DELAY_MS = 60 * 1000;

/** Stable log markers for alerting rules; see docs/runbooks/手工记账验证与恢复.md. */
export const CLEANUP_FAILED_ALERT = 'LEDGER_RECEIPT_CLEANUP_FAILED';
export const CLEANUP_OVERDUE_ALERT = 'LEDGER_RECEIPT_CLEANUP_OVERDUE';

export interface CleanupRunResult {
  cleared: number;
  /** false when the batch cap was reached and expired receipts may remain. */
  complete: boolean;
}

/**
 * Clears expired complete receipts (`ledger_requests.result`) only. Key digests, fingerprints,
 * success state, entry/tombstone links and result_version are durable dedup evidence (§7.2.7)
 * and are never touched here. Every instance may run this concurrently; the statement is
 * idempotent, so overlapping runs only clear the same rows once.
 */
@Injectable()
export class LedgerCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LedgerCleanupService.name);
  private timer?: ReturnType<typeof setTimeout>;
  private destroyed = false;
  private consecutiveFailures = 0;
  /** Start time of the last run that completed; overdue is measured from service start until then. */
  private lastCompleteAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.lastCompleteAt = Date.now();
    this.schedule(STARTUP_DELAY_MS);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  private schedule(delayMs: number): void {
    if (this.destroyed) return;
    this.timer = setTimeout(() => void this.runCycle(), delayMs);
  }

  private async runCycle(): Promise<void> {
    this.timer = undefined;
    if (this.destroyed) return;
    const startedAt = Date.now();
    let delay: number;
    try {
      const { complete } = await this.cleanExpiredReceipts();
      this.consecutiveFailures = 0;
      if (complete) {
        this.lastCompleteAt = startedAt;
        delay = CLEANUP_INTERVAL_MS;
      } else {
        delay = CONTINUATION_DELAY_MS;
      }
    } catch (error) {
      this.consecutiveFailures += 1;
      delay = Math.min(FAILURE_RETRY_MIN_MS * 2 ** (this.consecutiveFailures - 1), CLEANUP_INTERVAL_MS);
      // Only a stable class name is logged; driver messages may echo SQL or connection details.
      const kind = error instanceof Error ? error.constructor.name : 'unknown';
      this.logger.error(`${CLEANUP_FAILED_ALERT} 回执清理失败（error=${kind}，连续 ${this.consecutiveFailures} 次），${Math.round(delay / 60_000)}min 后重试`);
    }
    const sinceComplete = Date.now() - this.lastCompleteAt;
    if (sinceComplete >= OVERDUE_AFTER_MS) {
      this.logger.error(`${CLEANUP_OVERDUE_ALERT} 已 ${Math.floor(sinceComplete / HOUR_MS)}h 未完成回执清理，48h 保留上限有被突破风险，按运行手册处理`);
    }
    this.schedule(delay);
  }

  /**
   * One bounded cleanup pass. The cutoff is computed once per pass from the current clock, so
   * a retried pass never reuses a stale cutoff. Safe to call repeatedly and from the manual
   * `npm run ledger:cleanup` entry point.
   */
  async cleanExpiredReceipts(): Promise<CleanupRunResult> {
    const cutoff = new Date(Date.now() - RECEIPT_TTL_MS);
    let cleared = 0;
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch++) {
      const count = await this.prisma.$executeRaw`UPDATE ledger_requests SET result = NULL
        WHERE state = 'succeeded' AND result IS NOT NULL AND created_at <= ${cutoff}
        ORDER BY created_at LIMIT ${CLEANUP_BATCH_SIZE}`;
      cleared += count;
      if (count < CLEANUP_BATCH_SIZE) {
        this.logger.log(`回执清理完成，共清理 ${cleared} 条`);
        return { cleared, complete: true };
      }
    }
    this.logger.warn(`回执清理达到单轮上限（${cleared} 条），稍后继续`);
    return { cleared, complete: false };
  }
}
