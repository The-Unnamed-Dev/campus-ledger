import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { RemindersModule } from '../reminders/reminders.module.js';
import { PlannedExpenseRemindersController, PlannedExpensesController } from './planned-expenses.controller.js';
import { PlannedExpensesService } from './planned-expenses.service.js';

@Module({
  imports: [AuthModule, LedgerModule, RemindersModule],
  controllers: [PlannedExpensesController, PlannedExpenseRemindersController],
  providers: [PlannedExpensesService],
  exports: [PlannedExpensesService],
})
export class PlannedExpensesModule {}
