import { Module } from '@nestjs/common';
import { AUTH_CONFIG, AuthKeys, loadAuthConfig, type AuthConfig } from './auth-config.js';
import { AUTH_CLOCK } from './auth-error.js';
import { AuthRateLimiter } from './auth-rate-limiter.js';
import { AuthRequests } from './auth-requests.js';
import { AuthStore } from './auth-store.js';
import { AUTH_DELIVERY, DisabledDelivery, TestInbox } from './delivery.js';
import { PASSWORD_ENGINE, PasswordHasher, scryptEngine } from './password-hasher.js';
import { RegistrationController, RegistrationGuard } from './registration.controller.js';
import { RegistrationService } from './registration.service.js';

@Module({
  controllers: [RegistrationController],
  providers: [
    { provide: AUTH_CONFIG, useFactory: loadAuthConfig },
    { provide: AUTH_CLOCK, useValue: (): Date => new Date() },
    { provide: PASSWORD_ENGINE, useValue: scryptEngine },
    { provide: AUTH_DELIVERY, inject: [AUTH_CONFIG], useFactory: (config: AuthConfig) =>
      config.mode === 'test' ? new TestInbox() : new DisabledDelivery() },
    AuthKeys, AuthStore, AuthRateLimiter, AuthRequests, PasswordHasher, RegistrationService, RegistrationGuard,
  ],
  exports: [AuthKeys, PasswordHasher, AUTH_CONFIG],
})
export class AuthModule {}
