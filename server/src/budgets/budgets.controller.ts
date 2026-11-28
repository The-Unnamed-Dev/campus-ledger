import { Body, Controller, Get, Headers, Put, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { invalidBudget, parseBudgetQuery, parseBudgetSetting } from './budget-input.js';
import { BudgetsService } from './budgets.service.js';

interface BudgetRequest extends AuthenticatedRequest {
  originalUrl: string;
  headers: AuthenticatedRequest['headers'] & {
    'content-length'?: string; 'transfer-encoding'?: string; 'x-budget-include-planned'?: string;
  };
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
    const cycle = parseBudgetQuery(queryOf(request));
    // Spec 13 §3.2：只有月查询且请求头恰好是单个 `true` 才附带计划占用；
    // 周查询、缺头、重复头或其它值都按「不提供该能力」处理，且不查计划表。
    const flag = request.headers['x-budget-include-planned'];
    const includePlanned = cycle.period === 'month' && flag === 'true';
    return this.budgets.get(request.identity, cycle, includePlanned);
  }

  @Put()
  put(@Req() request: BudgetRequest, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
    if (queryOf(request).size !== 0) throw invalidBudget();
    return this.budgets.put(request.identity, ledgerIdempotencyKey(key), parseBudgetSetting(body));
  }
}
