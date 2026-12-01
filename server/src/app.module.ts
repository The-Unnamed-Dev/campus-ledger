import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminUsersModule } from './users/admin-users.js';
import { UsersModule } from './users/users.module.js';
import { CategoriesModule } from './categories/categories.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { BudgetsModule } from './budgets/budgets.module.js';
import { ImportsModule } from './imports/imports.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { EngagementModule } from './engagement/engagement.module.js';

import { AnnouncementsModule } from './announcements/announcements.js';
import { RemindersModule } from './reminders/reminders.module.js';
import { PlannedExpensesModule } from './planned-expenses/planned-expenses.module.js';
import { SubscriptionsModule } from './subscriptions/subscriptions.module.js';
import { AiModule } from './ai/ai.module.js';
import { GameModule } from './game/game.module.js';
import { BackupExportModule } from './backup-export/backup-export.module.js';

/**
 * 应用根模块。
 *
 * 配置、Prisma、健康检查各自是独立模块；业务模块后续挂到这里。
 */
@Module({
  imports: [AppConfigModule, PrismaModule, HealthModule, AuthModule, AnnouncementsModule, UsersModule, AdminUsersModule, CategoriesModule, LedgerModule, BudgetsModule, ImportsModule, ReportsModule, RemindersModule, SubscriptionsModule, PlannedExpensesModule, GameModule, EngagementModule, AiModule, BackupExportModule],
})
export class AppModule {}
