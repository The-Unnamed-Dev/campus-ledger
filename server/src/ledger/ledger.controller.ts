import { Body, Controller, Delete, Headers, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey, parseCreateEntry } from './create-entry.dto.js';
import { normalizeEditEntry, parseEditEntry } from './edit-entry.dto.js';
import { LedgerProblem } from './ledger-problem.js';
import { LedgerService } from './ledger.service.js';

function parseLedgerVersion(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new LedgerProblem('INVALID_REQUEST');
  const v = parseInt(value, 10);
  if (!Number.isInteger(v) || v < 1) throw new LedgerProblem('INVALID_REQUEST');
  return v;
}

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

  @Patch(':id')
  @HttpCode(200)
  edit(
    @Req() request: AuthenticatedRequest,
    @Param('id') entryId: string,
    @Headers('idempotency-key') key: unknown,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (Object.keys(query).length > 0) throw new LedgerProblem('INVALID_REQUEST');
    const dto = parseEditEntry(body);
    const normalized = normalizeEditEntry(dto, entryId);
    return this.ledger.edit(request.identity, entryId, ledgerIdempotencyKey(key), normalized);
  }

  @Delete(':id')
  @HttpCode(200)
  remove(
    @Req() request: AuthenticatedRequest,
    @Param('id') entryId: string,
    @Headers('idempotency-key') key: unknown,
    @Headers('x-ledger-version') versionHeader: unknown,
    @Query() query: Record<string, unknown>,
  ) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (Object.keys(query).length > 0) throw new LedgerProblem('INVALID_REQUEST');
    const clientVersion = parseLedgerVersion(versionHeader);
    return this.ledger.delete(request.identity, entryId, ledgerIdempotencyKey(key), clientVersion);
  }
}
