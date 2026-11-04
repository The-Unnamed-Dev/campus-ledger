import { BadRequestException, Body, Controller, Headers, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes.js';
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
    @Query() query: Record<string, unknown>,
    @Body() body: CreateEntryDto,
  ) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    validateRawLedgerBody(request.rawBody);
    if (Object.keys(query).length > 0) {
      throw new BadRequestException({ code: ErrorCode.INVALID_REQUEST, message: '璇锋眰鍖呭惈鏈０鏄庣殑鏌ヨ鍙傛暟' });
    }
    return this.ledger.create(request.identity, ledgerIdempotencyKey(key), body);
  }
}

const LEDGER_FIELDS = new Set(['amount', 'direction', 'categoryId', 'occurredOn', 'note']);

export function validateRawLedgerBody(rawBody: Buffer | undefined): void {
  if (!rawBody) return;
  const text = rawBody.toString('utf8');
  const members = [...text.matchAll(/"([^"\\]+)"\s*:/g)].map((match) => match[1]!);
  const seen = new Set<string>();
  for (const member of members) {
    if (!LEDGER_FIELDS.has(member) || seen.has(member)) {
      throw new BadRequestException({ code: ErrorCode.INVALID_REQUEST, message: '璇锋眰浣撳瓧娈垫棤鏁堟垨閲嶅' });
    }
    seen.add(member);
  }
}
