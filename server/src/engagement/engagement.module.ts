import { Injectable, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PointsService } from './points.service.js';
import { EngagementController } from './engagement.controller.js';
import { databaseNow, ENGAGEMENT_CLOCK } from './activity.js';

@Injectable()
export class EngagementWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = false;
  private readonly logger = new Logger(EngagementWorker.name);
  constructor(private readonly points: PointsService) {}
  onModuleInit() { if (process.env['ENGAGEMENT_ENABLED'] === 'true') this.schedule(1000); }
  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.running = this.points.sweep().catch(() => { this.logger.warn('ENGAGEMENT_RECOVERY_FAILED'); })
        .finally(() => { if (!this.stopped) this.schedule(10000); });
    }, delay);
    this.timer.unref();
  }
  async onModuleDestroy() { this.stopped = true; clearTimeout(this.timer); await this.running; }
}

@Module({ imports: [AuthModule, PrismaModule], controllers: [EngagementController],
  providers: [PointsService, EngagementWorker, { provide: ENGAGEMENT_CLOCK, useValue: databaseNow }], exports: [PointsService] })
export class EngagementModule {}
