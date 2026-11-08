import { Body, Controller, Get, Headers, Put, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { invalidBudget, parseBudgetQuery, parseBudgetSetting } from './budget-input.js';
import { BudgetsService } from './budgets.service.js';

interface BudgetRequest extends AuthenticatedRequest {
  originalUrl: string;
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
}

function queryOf(request: BudgetRequest): URLSearchParams {
  const index = request.originalUrl.indexOf('?');
  return new URLSearchParams(index < 0 ? '' : request.originalUrl.slice(index + 1));
}

@Controller('budgets')
export class BudgetsController {
  constructor(private readonly budgets: BudgetsService) {}

  @Get()
  get(@Req() request: BudgetRequest) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    const length = request.headers['content-length'];
    if (request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')) throw invalidBudget();
    return this.budgets.get(request.identity, parseBudgetQuery(queryOf(request)));
  }

  @Put()
  put(@Req() request: BudgetRequest, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (queryOf(request).size !== 0) throw invalidBudget();
    return this.budgets.put(request.identity, ledgerIdempotencyKey(key), parseBudgetSetting(body));
  }
}
