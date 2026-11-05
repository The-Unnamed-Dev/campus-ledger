import { Body, Controller, Headers, HttpCode, Post, UseGuards } from '@nestjs/common';
import { RegistrationGuard } from './registration.controller.js';
import { requestKey } from './registration.dto.js';
import { Public } from './session.guard.js';
import { ResetPasswordDto, ResetRequestDto } from './password-reset.dto.js';
import { PasswordResetService } from './password-reset.service.js';

@Controller('auth')
@UseGuards(RegistrationGuard)
export class PasswordResetController {
  constructor(private readonly resets: PasswordResetService) {}

  @Public()
  @Post('password-reset-requests')
  @HttpCode(202)
  issue(@Body() body: ResetRequestDto, @Headers('idempotency-key') key: unknown) {
    return this.resets.issue(body, requestKey(key));
  }

  @Public()
  @Post('password-resets')
  @HttpCode(200)
  reset(@Body() body: ResetPasswordDto, @Headers('idempotency-key') key: unknown) {
    return this.resets.reset(body, requestKey(key));
  }
}
