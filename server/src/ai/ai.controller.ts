
import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { AiAuthorizationService } from './ai-authorization.service.js';
import { invalidAiRequest, parseConsent, parseForeground, parseOpen, parseYearGrant } from './ai-input.js';

type AiRequest = AuthenticatedRequest & { originalUrl: string };

function identityOf(request: AiRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  if (request.originalUrl.includes('?')) throw invalidAiRequest();
  return request.identity;
}

@Controller('ai')
export class AiController {
  constructor(private readonly authorization: AiAuthorizationService) {}

  @Get('consent')
  get(@Req() request: AiRequest) {
    return this.authorization.get(identityOf(request));
  }

  @Put('consent')
  set(@Req() request: AiRequest, @Body() body: unknown) {
    return this.authorization.set(identityOf(request), parseConsent(body));
  }

  @Put('foreground')
  open(@Req() request: AiRequest, @Body() body: unknown) {
    return this.authorization.open(identityOf(request), parseOpen(body));
  }

  @Put('foreground/years')
  grantYears(@Req() request: AiRequest, @Body() body: unknown) {
    return this.authorization.grantYears(identityOf(request), parseYearGrant(body));
  }

  @Put('foreground/end')
  end(@Req() request: AiRequest, @Body() body: unknown) {
    return this.authorization.end(identityOf(request), parseForeground(body));
  }
}
