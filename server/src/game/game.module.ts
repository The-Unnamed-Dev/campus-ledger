import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EngagementModule } from '../engagement/engagement.module.js';
import { GameController } from './game.controller.js';
import { GameRequestCleanupService } from './game-request-cleanup.service.js';
import { GAME_CAPABILITY, GAME_CLOCK, databaseNow, readGameCapability } from './game-runtime.js';
import { GameService } from './game.service.js';

@Module({
  imports: [AuthModule, EngagementModule],
  controllers: [GameController],
  providers: [
    GameService,
    GameRequestCleanupService,
    { provide: GAME_CLOCK, useValue: databaseNow },
    { provide: GAME_CAPABILITY, useFactory: readGameCapability },
  ],
})
export class GameModule {}
