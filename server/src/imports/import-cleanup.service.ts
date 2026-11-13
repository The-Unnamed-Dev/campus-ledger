import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const BATCH_SIZE = 100;
const MAX_BATCHES = 20;
const HOUR = 3600000;

@Injectable()
export class ImportCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImportCleanupService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private active?: Promise<{ cleared: number; complete: boolean }>;
  private lastCompleteAt = Date.now();
  constructor(private readonly prisma: PrismaService) {}
  onModuleInit(): void { this.schedule(0); }
  onModuleDestroy(): void { this.stopped = true; clearTimeout(this.timer); }
  private schedule(delay: number): void {
    if (!this.stopped) this.timer = setTimeout(() => void this.scheduled(), delay).unref();
  }
  private async scheduled(): Promise<void> {
    let delay = 300000;
    try {
      const result = await this.run();
      if (result.complete) { this.lastCompleteAt = Date.now(); delay = HOUR; } else delay = 60000;
    } catch { this.logger.warn('IMPORT_CLEANUP_FAILED 导入暂存清理失败，将重试'); }
    if (Date.now() - this.lastCompleteAt >= 20 * HOUR) this.logger.error('IMPORT_CLEANUP_OVERDUE 导入暂存清理可能超时');
    this.schedule(delay);
  }
  async run(): Promise<{ cleared: number; complete: boolean }> {
    if (this.active) return this.active;
    const task = this.clean();
    this.active = task;
    try { return await task; } finally { this.active = undefined; }
  }
  /** Remove only expiring full receipts; operation and source evidence remain durable. */
  private async cleanReceipts(now: Date): Promise<boolean> {
    for (let pass = 0; pass < MAX_BATCHES && !this.stopped; pass++) {
      const expired = await this.prisma.importOperation.findMany({ where: { receiptExpiresAt: { lte: now } },
        select: { userId: true, operation: true, keyHash: true }, take: BATCH_SIZE, orderBy: { receiptExpiresAt: 'asc' } });
      if (!expired.length) return true;
      await this.prisma.importOperation.updateMany({ where: { receiptExpiresAt: { lte: now }, OR: expired },
        data: { receipt: Prisma.DbNull, receiptExpiresAt: null } });
      if (expired.length < BATCH_SIZE) return true;
    }
    return false;
  }
  private async clean(): Promise<{ cleared: number; complete: boolean }> {
    let cleared = 0;
    const now = new Date();
    if (!await this.cleanReceipts(now)) return { cleared, complete: false };
    for (let pass = 0; pass < MAX_BATCHES && !this.stopped; pass++) {
      const candidates = await this.prisma.importBatch.findMany({ where: { cleanedAt: null, OR: [
        { state: 'preview_ready', expiresAt: { lte: now } }, { state: 'cancelled' },
      ] }, select: { id: true }, take: BATCH_SIZE, orderBy: { expiresAt: 'asc' } });
      for (const candidate of candidates) await this.prisma.$transaction(async (tx) => {
        const batch = await tx.importBatch.findUnique({ where: { id: candidate.id } });
        if (!batch || batch.cleanedAt) return;
        if (batch.state === 'preview_ready' && batch.expiresAt <= now) {
          const updated = await tx.importBatch.updateMany({ where: { id: batch.id, state: 'preview_ready', expiresAt: { lte: now } },
            data: { state: 'expired', terminalAt: now } });
          if (!updated.count) return;
        } else if (batch.state !== 'cancelled') return;
        await tx.importRow.deleteMany({ where: { batchId: batch.id } });
        await tx.importBatch.update({ where: { id: batch.id }, data: { summary: Prisma.DbNull, cleanedAt: now } });
      });
      cleared += candidates.length;
      if (candidates.length < BATCH_SIZE) return { cleared, complete: true };
    }
    return { cleared, complete: false };
  }
}
