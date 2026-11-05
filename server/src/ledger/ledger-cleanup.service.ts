import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;

@Injectable()
export class LedgerCleanupService {
  private readonly logger = new Logger(LedgerCleanupService.name);

  constructor(private readonly prisma: PrismaService) {}

  async cleanExpiredReceipts(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - RECEIPT_TTL_MS);
    let attempt = 0;
    while (attempt < MAX_RETRIES) {
      try {
        const result = await this.prisma.ledgerRequest.updateMany({
          where: { state: 'succeeded', result: { not: Prisma.AnyNull }, createdAt: { lte: cutoff } },
          data: { result: Prisma.DbNull },
        });
        this.logger.log(`回执清理完成，共清理 ${result.count} 条`);
        return;
      } catch (error) {
        attempt++;
        const remaining = MAX_RETRIES - attempt;
        this.logger.warn(`回执清理失败（attempt=${attempt}），${remaining > 0 ? `${RETRY_DELAY_MS / 3600000}h 后重试` : '已放弃'}`);
        if (remaining === 0) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }
}
