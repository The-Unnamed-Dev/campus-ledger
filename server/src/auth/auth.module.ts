import { Module } from '@nestjs/common';
import { AUTH_CONFIG, AuthKeys, loadAuthConfig, type AuthConfig } from './auth-config.js';
import { AUTH_CLOCK } from './auth-error.js';
import { AuthRateLimiter } from './auth-rate-limiter.js';
import { AuthRequests } from './auth-requests.js';
import { AuthStore } from './auth-store.js';
import { AUTH_DELIVERY, DisabledDelivery, TestInbox } from './delivery.js';
import { PASSWORD_ENGINE, PasswordHasher, scryptEngine } from './password-hasher.js';
import { RegistrationController, RegistrationGuard } from './registration.controller.js';
import { DirectRegistrationController, DirectRegistrationGuard } from './direct-registration.controller.js';
import { RegistrationService } from './registration.service.js';
import { APP_GUARD } from '@nestjs/core';
import { LoginIngressGuard, SessionController } from './session.controller.js';
import { SessionGuard } from './session.guard.js';
import { SessionService } from './session.service.js';
import { AuthKeyRing } from './auth-key-ring.js';
import { PasswordChangeController } from './password-change.controller.js';
import { PasswordChangeService } from './password-change.service.js';
import { SecurityNotification } from './security-notification.js';
import { PasswordResetController } from './password-reset.controller.js';
import { PasswordResetService, RESET_LINK, resetLinkConfig } from './password-reset.service.js';

@Module({
  controllers: [RegistrationController, DirectRegistrationController, SessionController, PasswordChangeController, PasswordResetController],
  providers: [
    { provide: AUTH_CONFIG, useFactory: loadAuthConfig },
    { provide: AUTH_CLOCK, useValue: (): Date => new Date() },
    { provide: PASSWORD_ENGINE, useValue: scryptEngine },
    { provide: AUTH_DELIVERY, inject: [AUTH_CONFIG], useFactory: (config: AuthConfig) =>
      config.mode === 'test' ? new TestInbox() : new DisabledDelivery() },
    AuthKeys, AuthKeyRing, AuthStore, AuthRateLimiter, AuthRequests, PasswordHasher, RegistrationService, RegistrationGuard, DirectRegistrationGuard,
    SessionService, PasswordChangeService, SecurityNotification, PasswordResetService, { provide: RESET_LINK, useFactory: resetLinkConfig }, LoginIngressGuard, { provide: APP_GUARD, useClass: SessionGuard },
  ],
  exports: [AuthKeys, AuthKeyRing, PasswordHasher, SessionService, AUTH_CONFIG],
})
export class AuthModule {}
