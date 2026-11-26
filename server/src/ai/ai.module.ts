
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { AiLedgerInputService } from './ai-ledger-input.service.js';
import { AiReadPrismaService } from './ai-read-prisma.service.js';
import { AiController } from './ai.controller.js';
import { AiConversationController } from './ai-conversation.controller.js';
import { AiConversationService } from './ai-conversation.service.js';
import { AiConversationStore } from './ai-conversation.store.js';
import { AI_FETCH, AiModelClient } from './ai-model-client.js';
import { AiModelCredentials, EnvironmentAiModelCredentials } from './ai-model-credentials.js';

@Module({
  imports: [AuthModule],
  controllers: [AiController, AiConversationController],
  providers: [AiAuthorizationService, AiReadPrismaService, AiLedgerInputService,
    AiConversationStore, AiConversationService, AiModelClient,
    { provide: AiModelCredentials, useClass: EnvironmentAiModelCredentials },
    { provide: AI_FETCH, useValue: globalThis.fetch },
    { provide: AI_CLOCK, useValue: (): Date => new Date() }],
  exports: [AiLedgerInputService],
})
export class AiModule {}
