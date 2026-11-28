import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

const MINUTE_MS = 60000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 20;

@Injectable()
export class GameRequestCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GameRequestCleanupService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.schedule(MINUTE_MS);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    if (!this.stopped) this.timer = setTimeout(() => void this.run(), delay).unref();
  }

  private async run(): Promise<void> {
    let delay = 5 * MINUTE_MS;
    try {
      delay = await this.clearExpiredReceipts() ? 60 * MINUTE_MS : MINUTE_MS;
    } catch {
      this.logger.warn('GAME_RECEIPT_CLEANUP_FAILED 校园回执清理失败，稍后重试');
    }
    this.schedule(delay);
  }

  /** 只清理到期响应，键摘要、指纹及成功时间继续作为持久证据。 */
  async clearExpiredReceipts(now = new Date()): Promise<boolean> {
    for (let batch = 0; batch < MAX_BATCHES && !this.stopped; batch++) {
      const count = await this.prisma.$executeRaw`UPDATE game_requests
        SET result = NULL, receipt_expires_at = NULL
        WHERE receipt_expires_at <= ${now}
        ORDER BY receipt_expires_at LIMIT ${BATCH_SIZE}`;
      if (count < BATCH_SIZE) return true;
    }
    return false;
  }
}
