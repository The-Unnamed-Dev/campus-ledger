import { Body, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { CreateEntryDto, ledgerIdempotencyKey } from './create-entry.dto.js';
import { LedgerService } from './ledger.service.js';

@Controller('ledger/entries')
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Post()
  @HttpCode(201)
  create(
    @Req() request: AuthenticatedRequest,
    @Headers('idempotency-key') key: unknown,
    @Body() body: CreateEntryDto,
  ) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    return this.ledger.create(request.identity, ledgerIdempotencyKey(key), body);
  }
}
