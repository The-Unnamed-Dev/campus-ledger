
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { AiLedgerInputService } from './ai-ledger-input.service.js';
import { AiReadPrismaService } from './ai-read-prisma.service.js';
import { AiController } from './ai.controller.js';

@Module({
  imports: [AuthModule],
  controllers: [AiController],
  providers: [AiAuthorizationService, AiReadPrismaService, AiLedgerInputService,
    { provide: AI_CLOCK, useValue: (): Date => new Date() }],
  exports: [AiLedgerInputService],
})
export class AiModule {}
