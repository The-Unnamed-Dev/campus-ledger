import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

const HOUR_MS = 3600000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 20;

@Injectable()
export class BudgetCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BudgetCleanupService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private lastCompleteAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.lastCompleteAt = Date.now();
    this.schedule(60000);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    if (!this.stopped) this.timer = setTimeout(() => void this.run(), delay).unref();
  }

  private async run(): Promise<void> {
    let delay = 5 * 60000;
    try {
      const result = await this.cleanExpiredReceipts();
      if (result.complete) {
        this.lastCompleteAt = Date.now();
        delay = HOUR_MS;
      } else {
        delay = 60000;
      }
    } catch {
      this.logger.warn('BUDGET_RECEIPT_CLEANUP_FAILED 预算回执清理失败，稍后重试');
    }
    if (Date.now() - this.lastCompleteAt >= 20 * HOUR_MS) {
      this.logger.error('BUDGET_RECEIPT_CLEANUP_OVERDUE 预算回执可能超过清除期限');
    }
    this.schedule(delay);
  }

  async cleanExpiredReceipts(now = new Date()): Promise<{ cleared: number; complete: boolean }> {
    let cleared = 0;
    for (let batch = 0; batch < MAX_BATCHES && !this.stopped; batch++) {
      const count = await this.prisma.$executeRaw`UPDATE budget_operations
        SET receipt_amount_minor = NULL, receipt_expires_at = NULL
        WHERE receipt_expires_at <= ${now}
        ORDER BY receipt_expires_at LIMIT ${BATCH_SIZE}`;
      cleared += count;
      if (count < BATCH_SIZE) return { cleared, complete: true };
    }
    return { cleared, complete: false };
  }
}
