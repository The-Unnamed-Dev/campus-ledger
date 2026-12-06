
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EngagementModule } from '../engagement/engagement.module.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { AiLedgerInputService } from './ai-ledger-input.service.js';
import { AiReadPrismaService } from './ai-read-prisma.service.js';
import { AiController } from './ai.controller.js';
import { AiConversationController } from './ai-conversation.controller.js';
import { AiConversationService } from './ai-conversation.service.js';
import { AiConversationStore } from './ai-conversation.store.js';
import { AI_FETCH, AiModelClient } from './ai-model-client.js';
import { createHuaweiFetch } from './ai-huawei-fetch.js';
import { AiModelCredentials, ManagedAiModelCredentials } from './ai-model-credentials.js';
import { AiCredentialCrypto } from './ai-credential-crypto.js';
import { AiCredentialService } from './ai-credential.service.js';
import { AiCredentialController } from './ai-credential.controller.js';
import { AiModelUsageStore } from './ai-model-usage.store.js';
import { AiTokenPricing } from './ai-token-pricing.js';
import { databaseNow } from '../engagement/activity.js';
import { AI_CLASSIFICATION_CLOCK, AI_CLASSIFICATION_EXECUTOR_READY } from './ai-classification-input.js';
import { AiClassificationStore } from './ai-classification.store.js';
import { AiClassificationController } from './ai-classification.controller.js';
import { AiClassificationWorker } from './ai-classification.worker.js';
import { AiClassificationService } from './ai-classification.service.js';

@Module({
  imports: [AuthModule, EngagementModule],
  controllers: [AiController, AiConversationController, AiClassificationController, AiCredentialController],
  providers: [AiAuthorizationService, AiReadPrismaService, AiLedgerInputService,
    AiConversationStore, AiConversationService, AiModelClient, AiModelUsageStore, AiTokenPricing,
    AiClassificationStore, AiClassificationWorker, AiClassificationService, AiCredentialCrypto, AiCredentialService,
    { provide: AI_CLASSIFICATION_CLOCK, useValue: databaseNow },
    { provide: AI_CLASSIFICATION_EXECUTOR_READY, useValue: true },
    { provide: AiModelCredentials, useClass: ManagedAiModelCredentials },
    { provide: AI_FETCH, useValue: createHuaweiFetch() },
    { provide: AI_CLOCK, useValue: (): Date => new Date() }],
  exports: [AiLedgerInputService, AiModelUsageStore],
})
export class AiModule {}
