import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { SubscriptionRemindersController, SubscriptionsController } from './subscriptions.controller.js';
import { SUBSCRIPTION_CLOCK, SubscriptionsService } from './subscriptions.service.js';

@Module({
  imports: [AuthModule],
  controllers: [SubscriptionsController, SubscriptionRemindersController],
  providers: [SubscriptionsService, { provide: SUBSCRIPTION_CLOCK, useValue: () => new Date() }],
  exports: [SubscriptionsService],
})
export class SubscriptionsModule {}
