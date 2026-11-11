import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { toPoolConfig } from '../prisma/pool-config.js';

/**
 * 预算聚合可能在数据库或网络故障中长时间占用连接。单独限制该读取池，
 * 避免并发查询占满鉴权、记账和预算写入共用的连接池。
 */
@Injectable()
export class BudgetReadPrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super({ adapter: new PrismaMariaDb({ ...toPoolConfig(config.db), connectionLimit: 1 }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
