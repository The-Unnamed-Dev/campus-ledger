import {
  Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res,
} from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import {
  invalidPlannedExpense, readPlannedExpenseConversion, readPlannedExpenseDeletion, readPlannedExpenseDraft, readPlannedExpenseId,
  readPlannedExpensePatch, readVersion,
} from './planned-expense-input.js';
import { LIST_LIMIT_MAX, PlannedExpensesService } from './planned-expenses.service.js';

function identityOf(request: AuthenticatedRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}

function rejectQuery(query: Record<string, unknown>) {
  if (Object.keys(query).length > 0) throw invalidPlannedExpense();
}

/** 列表只接受分页参数：终态计划可能累积到几百条，客户端要能继续往后读。 */
function readListQuery(query: Record<string, unknown>): { cursor?: string; limit?: number } {
  const unknown = Object.keys(query).filter((key) => key !== 'cursor' && key !== 'limit');
  if (unknown.length) throw invalidPlannedExpense();
  const options: { cursor?: string; limit?: number } = {};
  const cursor = query['cursor'];
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) throw invalidPlannedExpense();
    options.cursor = cursor;
  }
  const limit = query['limit'];
  if (limit !== undefined) {
    if (typeof limit !== 'string' || !/^\d+$/.test(limit)) throw invalidPlannedExpense();
    const parsed = Number.parseInt(limit, 10);
    if (parsed < 1 || parsed > LIST_LIMIT_MAX) throw invalidPlannedExpense();
    options.limit = parsed;
  }
  return options;
}

function parseVersionHeader(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw invalidPlannedExpense();
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw invalidPlannedExpense();
  return parsed;
}

@Controller('planned-expenses')
export class PlannedExpensesController {
  constructor(private readonly planned: PlannedExpensesService) {}

  @Get()
  list(@Req() request: AuthenticatedRequest, @Query() query: Record<string, unknown>) {
    const identity = identityOf(request);
    return this.planned.list(identity, readListQuery(query));
  }

  @Post()
  async create(@Req() request: AuthenticatedRequest, @Query() query: Record<string, unknown>,
    @Body() body: unknown, @Res({ passthrough: true }) response: Pick<ServerResponse, 'statusCode'>) {
    const identity = identityOf(request);
    rejectQuery(query);
    const { planned, replayed } = await this.planned.create(identity, readPlannedExpenseDraft(body));
    // 重放返回 200，首次创建由框架返回 201。
    if (replayed) response.statusCode = HttpStatus.OK;
    return planned;
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  update(@Req() request: AuthenticatedRequest, @Param('id') id: string,
    @Query() query: Record<string, unknown>, @Body() body: unknown) {
    const identity = identityOf(request);
    rejectQuery(query);
    const plannedId = readPlannedExpenseId(id);
    return this.planned.update(identity, plannedId, readPlannedExpensePatch(body));
  }

  @Post(':id/convert')
  @HttpCode(HttpStatus.OK)
  convert(@Req() request: AuthenticatedRequest, @Param('id') id: string,
    @Query() query: Record<string, unknown>, @Body() body: unknown) {
    const identity = identityOf(request);
    rejectQuery(query);
    const plannedId = readPlannedExpenseId(id);
    return this.planned.convert(identity, plannedId, readPlannedExpenseConversion(body));
  }

  @Post(':id/delete')
  @HttpCode(HttpStatus.OK)
  softDelete(@Req() request: AuthenticatedRequest, @Param('id') id: string,
    @Query() query: Record<string, unknown>, @Body() body: unknown) {
    const identity = identityOf(request);
    rejectQuery(query);
    return this.planned.softDelete(identity, readPlannedExpenseId(id), readPlannedExpenseDeletion(body));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  cancel(@Req() request: AuthenticatedRequest, @Param('id') id: string,
    @Headers('x-planned-expense-version') versionHeader: unknown,
    @Query() query: Record<string, unknown>) {
    const identity = identityOf(request);
    rejectQuery(query);
    const plannedId = readPlannedExpenseId(id);
    return this.planned.cancel(identity, plannedId, readVersion(parseVersionHeader(versionHeader)));
  }
}

/** #104 的提醒生成入口；挂在提醒命名空间下，与 #101 的其它接口同前缀。 */
@Controller('reminders/planned-expenses')
export class PlannedExpenseRemindersController {
  constructor(private readonly planned: PlannedExpensesService) {}

  @Post('evaluate')
  @HttpCode(HttpStatus.OK)
  evaluate(@Req() request: AuthenticatedRequest, @Query() query: Record<string, unknown>) {
    const identity = identityOf(request);
    rejectQuery(query);
    return this.planned.evaluate(identity);
  }
}
