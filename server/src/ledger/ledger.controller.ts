import { Body, Controller, Headers, HttpCode, Post, Query, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey, parseCreateEntry } from './create-entry.dto.js';
import { LedgerProblem } from './ledger-problem.js';
import { LedgerService } from './ledger.service.js';

@Controller('ledger/entries')
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Post()
  @HttpCode(201)
  create(
    @Req() request: AuthenticatedRequest,
    @Headers('idempotency-key') key: unknown,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (Object.keys(query).length > 0) throw new LedgerProblem('INVALID_REQUEST');
    return this.ledger.create(request.identity, ledgerIdempotencyKey(key), parseCreateEntry(body));
  }
}
