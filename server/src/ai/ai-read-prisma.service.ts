
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { toPoolConfig } from '../prisma/pool-config.js';

@Injectable()
export class AiReadPrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    // Full-year projections must not occupy connections used for writes and authentication.
    super({ adapter: new PrismaMariaDb({ ...toPoolConfig(config.db), connectionLimit: 1 }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
