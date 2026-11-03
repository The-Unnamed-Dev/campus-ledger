import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { UsersModule } from './users/users.module.js';

/**
 * 应用根模块。
 *
 * 配置、Prisma、健康检查各自是独立模块；业务模块后续挂到这里。
 */
@Module({
  imports: [AppConfigModule, PrismaModule, HealthModule, AuthModule, UsersModule],
})
export class AppModule {}
