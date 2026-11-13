import { Controller, Get, Param, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { LedgerQueryService } from './ledger-query.service.js';
import { parseCategoryShareQuery } from './category-share.js';
import { ledgerEntryId, parseLedgerQuery } from './query-entry.dto.js';
import { LedgerProblem } from './ledger-problem.js';
import { parseStatisticsQuery } from './ledger-statistics.js';
import { parseCalendarQuery } from './ledger-calendar.js';

interface QueryRequest extends AuthenticatedRequest {
  originalUrl: string;
  body?: unknown;
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
}

function rejectBody(request: QueryRequest): void {
  // Also reject non-JSON/chunked payloads that the JSON parser would otherwise ignore.
  if (request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  if (request.body !== undefined && (request.body === null || typeof request.body !== 'object' ||
    Array.isArray(request.body) || Object.keys(request.body).length !== 0)) throw new LedgerProblem('INVALID_REQUEST');
}

@Controller('ledger/entries')
export class LedgerQueryController {
  constructor(private readonly ledger: LedgerQueryService) {}

  @Get()
  list(@Req() request: QueryRequest) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    rejectBody(request);
    return this.ledger.list(request.identity, parseLedgerQuery(request.originalUrl));
  }

  @Get(':id')
  detail(@Req() request: QueryRequest, @Param('id') id: string) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    rejectBody(request);
    parseLedgerQuery(request.originalUrl, true);
    return this.ledger.detail(request.identity, ledgerEntryId(id));
  }
}

@Controller('ledger/calendar')
export class LedgerCalendarController {
  constructor(private readonly ledger: LedgerQueryService) {}

  @Get()
  calendar(@Req() request: QueryRequest) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    rejectBody(request);
    return this.ledger.calendar(request.identity, parseCalendarQuery(request.originalUrl));
  }
}

@Controller('statistics')
export class LedgerStatisticsController {
  constructor(private readonly ledger: LedgerQueryService) {}

  @Get('overview')
  overview(@Req() request: QueryRequest) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    rejectBody(request);
    return this.ledger.statistics(request.identity, parseStatisticsQuery(request.originalUrl));
  }

  @Get('categories')
  categories(@Req() request: QueryRequest) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    rejectBody(request);
    return this.ledger.categoryShare(request.identity, parseCategoryShareQuery(request.originalUrl));
  }
}
