import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BudgetCleanupService } from './budget-cleanup.service.js';
import { BudgetReadPrismaService } from './budget-read-prisma.service.js';
import { BudgetsController } from './budgets.controller.js';
import { BudgetsService } from './budgets.service.js';

@Module({
  imports: [AuthModule],
  controllers: [BudgetsController],
  providers: [BudgetsService, BudgetCleanupService, BudgetReadPrismaService],
  exports: [BudgetReadPrismaService],
})
export class BudgetsModule {}
