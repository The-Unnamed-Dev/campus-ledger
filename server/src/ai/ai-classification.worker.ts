import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AiClassificationStore } from './ai-classification.store.js';
import { AiClassificationService } from './ai-classification.service.js';

/** Recovery stays active independently of admission; model waits never block recovery scans. */
@Injectable()
export class AiClassificationWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = false;
  private readonly logger = new Logger(AiClassificationWorker.name);
  constructor(private readonly store: AiClassificationStore, private readonly executor: AiClassificationService) {}
  onModuleInit() { this.schedule(1000); }
  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.running = this.store.recover().then(() => this.executor.sweep()).catch(() => { this.logger.warn('AI_CLASSIFICATION_SCAN_UNCONFIRMED'); })
        .finally(() => { if (!this.stopped) this.schedule(1000); });
    }, delay);
    this.timer.unref();
  }
  async onModuleDestroy() { this.stopped = true; clearTimeout(this.timer); await this.running; await this.executor.shutdown(); }
}
