import { Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Optional, Post, Req, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, Matches, ValidateBy } from 'class-validator';
import { AUTH_CONFIG, type AuthConfig } from './auth-config.js';
import { unavailable } from './auth-error.js';
import { AuthRateLimiter } from './auth-rate-limiter.js';
import { RegistrationGuard, type AuthHttpRequest } from './registration.controller.js';
import { requestKey } from './registration.dto.js';
import { bearer, Public, type AuthenticatedRequest } from './session.guard.js';
import { SessionService } from './session.service.js';
import { PhoneAuthService } from './phone-auth.service.js';

export class LoginDto {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: (value: unknown) => typeof value === 'string' &&
    !/[\p{Cc}\p{Cs}]/u.test(value) && Array.from(value).length >= 6 && Array.from(value).length <= 128 } })
  password!: string;
}

@Injectable()
export class LoginIngressGuard extends RegistrationGuard {
  constructor(@Inject(AUTH_CONFIG) config: AuthConfig, rates: AuthRateLimiter) {
    super(config, rates);
  }
  override async checkRequest(request: AuthHttpRequest): Promise<boolean> {
    return super.checkRequest(request, true);
  }
}

@Controller('auth')
export class SessionController {
  constructor(private readonly sessions: SessionService, @Optional() private readonly phones?: PhoneAuthService) {}

  @Public()
  @UseGuards(LoginIngressGuard)
  @Post('login')
  @HttpCode(200)
  login(@Body() body: LoginDto, @Headers('idempotency-key') key: unknown) {
    return this.sessions.login(body.account, body.password, requestKey(key));
  }

  @Public()
  @Post('logout')
  @HttpCode(200)
  logout(@Headers('authorization') authorization: unknown) {
    return this.sessions.logout(bearer(authorization));
  }

  @Get('me')
  me(@Req() request: AuthenticatedRequest) {
    if (!request.identity) throw unavailable();
    return this.phones ? this.phones.me(request.identity) : this.sessions.me(request.identity);
  }
}
