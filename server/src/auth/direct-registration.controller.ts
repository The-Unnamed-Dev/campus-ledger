import { Body, CanActivate, Controller, ExecutionContext, Headers, HttpCode, Injectable, Post, UseGuards } from '@nestjs/common';
import { DirectRegistrationDto, requestKey } from './registration.dto.js';
import { RegistrationGuard, rejectReservedInputKeys, type AuthHttpRequest } from './registration.controller.js';
import { RegistrationService } from './registration.service.js';
import { Public } from './session.guard.js';

@Injectable()
export class DirectRegistrationGuard implements CanActivate {
  constructor(private readonly ingress: RegistrationGuard) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthHttpRequest>();
    await this.ingress.checkDirectRequest(request);
    rejectReservedInputKeys(request.body);
    return true;
  }
}

@Controller('auth')
export class DirectRegistrationController {
  constructor(private readonly registration: RegistrationService) {}

  @Post('dev-registration')
  @Public()
  @UseGuards(DirectRegistrationGuard)
  @HttpCode(201)
  registerDirect(@Body() body: DirectRegistrationDto, @Headers('idempotency-key') key: unknown) {
    return this.registration.registerDirect(body, requestKey(key));
  }
}
