import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AiClassificationStore } from './ai-classification.store.js';

/** #147 recovery skeleton; #148 adds execution through the existing model client and budget. */
@Injectable()
export class AiClassificationWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = false;
  private readonly logger = new Logger(AiClassificationWorker.name);
  constructor(private readonly store: AiClassificationStore) {}
  onModuleInit() { this.schedule(1000); }
  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.running = this.store.recover().catch(() => { this.logger.warn('AI_CLASSIFICATION_SCAN_UNCONFIRMED'); })
        .finally(() => { if (!this.stopped) this.schedule(10000); });
    }, delay);
    this.timer.unref();
  }
  async onModuleDestroy() { this.stopped = true; clearTimeout(this.timer); await this.running; }
}
