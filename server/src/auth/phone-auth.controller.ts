import {
  Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Param, Post, Req, UseGuards,
  type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import { AUTH_CONFIG, type AuthConfig } from './auth-config.js';
import { AuthProblem, unavailable } from './auth-error.js';
import { RegistrationGuard, rejectReservedInputKeys, type AuthHttpRequest } from './registration.controller.js';
import { requestKey } from './registration.dto.js';
import { Public, type AuthenticatedRequest } from './session.guard.js';
import {
  PhoneBindingDto, ConfirmPhoneBindingDto, PhoneChangeDto, ConfirmPhoneChangeDto,
  PhoneRegistrationDto, ConfirmPhoneRegistrationDto, PhoneResetDto, ConfirmPhoneResetDto,
  PhoneRebindOldDto, PhoneRebindNewDto, ConfirmPhoneRebindDto,
} from './phone-auth.dto.js';
import { PhoneAuthService } from './phone-auth.service.js';

@Injectable()
export class PhoneAuthGuard implements CanActivate {
  constructor(
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig & { readonly phoneMode?: 'disabled' | 'test' | 'aliyun' },
    private readonly registration: RegistrationGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthHttpRequest & { method: string }>();
    const mode = this.config.phoneMode;
    if (request.method !== 'GET' && mode !== 'test' && mode !== 'aliyun') throw unavailable();
    await this.registration.checkRequest(request, true);
    rejectReservedInputKeys(request.body);
    return true;
  }
}

function identity(request: AuthenticatedRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}

@Controller('auth/phone')
@UseGuards(PhoneAuthGuard)
export class PhoneAuthController {
  constructor(private readonly phones: PhoneAuthService) {}

  @Public()
  @Post('registration/challenges')
  @HttpCode(202)
  issueRegistration(@Body() body: PhoneRegistrationDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.issueRegistration(body, requestKey(key));
  }

  @Public()
  @Post('registration/confirm')
  @HttpCode(201)
  register(@Body() body: ConfirmPhoneRegistrationDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.register(body, requestKey(key));
  }

  @Public()
  @Post('password-reset/challenges')
  @HttpCode(202)
  issueReset(
    @Body() body: PhoneResetDto,
    @Headers('idempotency-key') key: unknown,
    @Headers('x-phone-reset-feedback') feedback: unknown,
  ) {
    return this.phones.issueReset(body, requestKey(key), feedback === 'binding-v1');
  }

  @Public()
  @Post('password-reset/confirm')
  @HttpCode(200)
  reset(@Body() body: ConfirmPhoneResetDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.reset(body, requestKey(key));
  }

  @Post('password-change/challenges')
  @HttpCode(202)
  issueChange(@Req() request: AuthenticatedRequest, @Body() body: PhoneChangeDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.issueChange(identity(request), body, requestKey(key));
  }

  @Post('password-change/confirm')
  @HttpCode(200)
  change(@Req() request: AuthenticatedRequest, @Body() body: ConfirmPhoneChangeDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.change(identity(request), body, requestKey(key));
  }

  @Post('binding/challenges')
  @HttpCode(202)
  issueBinding(@Req() request: AuthenticatedRequest, @Body() body: PhoneBindingDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.issueBinding(identity(request), body, requestKey(key));
  }

  @Post('binding/confirm')
  @HttpCode(200)
  bind(@Req() request: AuthenticatedRequest, @Body() body: ConfirmPhoneBindingDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.bind(identity(request), body, requestKey(key));
  }

  @Post('rebind/old-challenges')
  @HttpCode(202)
  issueRebindOld(@Req() request: AuthenticatedRequest, @Body() body: PhoneRebindOldDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.issueRebindOld(identity(request), body, requestKey(key));
  }

  @Post('rebind/new-challenges')
  @HttpCode(202)
  issueRebindNew(@Req() request: AuthenticatedRequest, @Body() body: PhoneRebindNewDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.issueRebindNew(identity(request), body, requestKey(key));
  }

  @Post('rebind/confirm')
  @HttpCode(200)
  rebind(@Req() request: AuthenticatedRequest, @Body() body: ConfirmPhoneRebindDto, @Headers('idempotency-key') key: unknown) {
    return this.phones.rebind(identity(request), body, requestKey(key));
  }

  @Get('operation-receipts/:key')
  receipt(@Req() request: AuthenticatedRequest, @Param('key') key: string) {
    return this.phones.receipt(identity(request), requestKey(key));
  }
}
