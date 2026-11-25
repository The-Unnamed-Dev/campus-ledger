import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BudgetsModule } from '../budgets/budgets.module.js';
import { RemindersController } from './reminders.controller.js';
import { REMINDER_CLOCK, RemindersService } from './reminders.service.js';

@Module({
  imports: [AuthModule, BudgetsModule],
  controllers: [RemindersController],
  providers: [RemindersService, { provide: REMINDER_CLOCK, useValue: () => new Date() }],
  exports: [RemindersService],
})
export class RemindersModule {}
