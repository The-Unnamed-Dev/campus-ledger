import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { IsString, ValidateBy } from 'class-validator';
import { LoginIngressGuard } from './session.controller.js';
import { requestKey } from './registration.dto.js';
import type { AuthenticatedRequest } from './session.guard.js';
import { unavailable } from './auth-error.js';
import { AUTH_CONFIG, type AuthConfig } from './auth-config.js';
import { Inject } from '@nestjs/common';
import { PasswordChangeService } from './password-change.service.js';

const validFormat = (value: unknown) => typeof value === 'string' &&
  !/[\p{Cc}\p{Cs}]/u.test(value) && Array.from(value).length >= 6 && Array.from(value).length <= 128;

export class PasswordChangeDto {
  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: validFormat } })
  oldPassword!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: validFormat } })
  newPassword!: string;
}

@Controller('auth/password')
@UseGuards(LoginIngressGuard)
export class PasswordChangeController {
  constructor(private readonly changes: PasswordChangeService,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig) {}

  @Post('change')
  @HttpCode(200)
  change(@Req() request: AuthenticatedRequest, @Body() body: PasswordChangeDto,
    @Headers('idempotency-key') key: unknown) {
    if (!request.identity) throw unavailable();
    if (this.config.legacyPhoneWritesDisabled) throw unavailable();
    return this.changes.change(request.identity, body.oldPassword, body.newPassword, requestKey(key));
  }

  @Get('change-receipts/:key')
  receipt(@Req() request: AuthenticatedRequest, @Param('key') key: string) {
    if (!request.identity) throw unavailable();
    return this.changes.receipt(request.identity, requestKey(key));
  }
}
