import { Injectable, Module } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthModule } from '../auth/auth.module.js';
import { LedgerController } from './ledger.controller.js';
import { LedgerStore } from './ledger-store.js';
import { LedgerRuntime, LedgerService } from './ledger.service.js';
import { PrismaLedgerStore } from './prisma-ledger.store.js';

@Injectable()
class SystemLedgerRuntime extends LedgerRuntime {
  now(): Date { return new Date(); }
  id(): string { return randomBytes(16).toString('hex'); }
}

@Module({
  imports: [AuthModule],
  controllers: [LedgerController],
  providers: [
    PrismaLedgerStore,
    { provide: LedgerStore, useExisting: PrismaLedgerStore },
    SystemLedgerRuntime,
    { provide: LedgerRuntime, useExisting: SystemLedgerRuntime },
    LedgerService,
  ],
})
export class LedgerModule {}
