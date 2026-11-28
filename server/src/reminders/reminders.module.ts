import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BudgetsModule } from '../budgets/budgets.module.js';
import { RemindersController } from './reminders.controller.js';
import { REMINDER_CLOCK, RemindersService } from './reminders.service.js';

@Module({
  imports: [AuthModule, BudgetsModule],
  controllers: [RemindersController],
  providers: [RemindersService, { provide: REMINDER_CLOCK, useValue: () => new Date() }],
  // REMINDER_CLOCK 一并导出：#104 的计划支出提醒与提醒服务共用同一个时钟。
  exports: [RemindersService, REMINDER_CLOCK],
})
export class RemindersModule {}
