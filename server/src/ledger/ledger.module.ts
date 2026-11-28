import { Injectable, Module } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthModule } from '../auth/auth.module.js';
import { LedgerController } from './ledger.controller.js';
import { LedgerStore } from './ledger-store.js';
import { LedgerRuntime, LedgerService } from './ledger.service.js';
import { PrismaLedgerStore } from './prisma-ledger.store.js';
import { LedgerCalendarController, LedgerQueryController, LedgerStatisticsController } from './ledger-query.controller.js';
import { LedgerQueryService } from './ledger-query.service.js';
import { LEDGER_CAPABILITY, readLedgerCapability } from './ledger-capability.js';
import { LedgerCleanupService } from './ledger-cleanup.service.js';
import { LedgerInstallmentController } from './ledger-installment.controller.js';

@Injectable()
class SystemLedgerRuntime extends LedgerRuntime {
  now(): Date { return new Date(); }
  id(): string { return randomBytes(16).toString('hex'); }
}

@Module({
  imports: [AuthModule],
  controllers: [LedgerController, LedgerQueryController, LedgerStatisticsController, LedgerCalendarController, LedgerInstallmentController],
  providers: [
    PrismaLedgerStore,
    { provide: LedgerStore, useExisting: PrismaLedgerStore },
    SystemLedgerRuntime,
    { provide: LedgerRuntime, useExisting: SystemLedgerRuntime },
    { provide: LEDGER_CAPABILITY, useFactory: readLedgerCapability },
    LedgerService,
    LedgerQueryService,
    LedgerCleanupService,
  ],
  // #104：计划支出转实际支出时复用记账写入路径与幂等键。
  exports: [LedgerService],
})
export class LedgerModule {}
