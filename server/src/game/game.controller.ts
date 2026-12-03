import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { validateRawLedgerBody } from '../ledger/ledger-ingress.js';
import { businessMonthBounds } from '../ledger/business-date.js';
import { GameService } from './game.service.js';

interface GameRequest extends AuthenticatedRequest {
  originalUrl: string;
  rawBody?: Buffer;
  headers: AuthenticatedRequest['headers'] & {
    'content-length'?: string; 'transfer-encoding'?: string; 'content-type'?: string;
  };
}

const invalid = () => new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '请求参数不合法' });
const hasBody = (request: GameRequest): boolean => {
  const length = request.headers['content-length'];
  return request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
};
const isJson = (request: GameRequest): boolean =>
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(request.headers['content-type'] ?? '');
const isEmptyObject = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0;
const isGameId = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 32 && /^[0-9a-f]+$/.test(value);
const mergeFields = new Set(['buildingIds']);
const exchangeFields = new Set(['points']);
const jobFields = new Set(['buildingId']);

function mergeIds(request: GameRequest, body: unknown): [string, string] {
  if (!isJson(request)) throw invalid();
  try {
    validateRawLedgerBody(request.rawBody, mergeFields);
  } catch {
    throw invalid();
  }
  const ids = (body as { buildingIds?: unknown }).buildingIds;
  if (!Array.isArray(ids) || ids.length !== 2 || !isGameId(ids[0]) || !isGameId(ids[1])) throw invalid();
  return [ids[0], ids[1]];
}

function identityOf(request: GameRequest, allowQuery = false) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  // 只有校史馆接受查询参数。
  if (!allowQuery && request.originalUrl.includes('?')) throw invalid();
  return request.identity;
}

@Controller('game')
export class GameController {
  constructor(private readonly game: GameService) {}

  @Get('campus')
  campus(@Req() request: GameRequest) {
    const identity = identityOf(request);
    if (hasBody(request)) throw invalid();
    return this.game.campus(identity);
  }

  @Get('seasons')
  seasons(@Req() request: GameRequest) {
    const identity = identityOf(request, true);
    if (hasBody(request)) throw invalid();
    const query = request.originalUrl.split('?');
    if (query.length === 1) return this.game.seasons(identity);
    const fields = [...new URLSearchParams(query[1])];
    const cursor = fields[0]?.[1];
    if (query.length !== 2 || fields.length !== 1 || fields[0]?.[0] !== 'cursor') throw invalid();
    try { businessMonthBounds(cursor); } catch { throw invalid(); }
    return this.game.seasons(identity, cursor);
  }

  @Post('builds/sync')
  @HttpCode(200)
  sync(@Req() request: GameRequest, @Body() body: unknown) {
    const identity = identityOf(request);
    // 无请求体；只容忍 JSON 空对象，其余一律拒绝，避免客户端以为可以指定账目。
    // JSON 解析器不处理其他类型，req.body 会是空对象，所以按原始请求头判断有没有请求体。
    if (hasBody(request) ? !(isJson(request) && isEmptyObject(body)) : !(body === undefined || isEmptyObject(body))) {
      throw invalid();
    }
    return this.game.sync(identity);
  }

  @Post('merges')
  @HttpCode(200)
  merge(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    const identity = identityOf(request);
    return this.game.merge(identity, ledgerIdempotencyKey(key), mergeIds(request, body));
  }

  @Post('exchanges')
  @HttpCode(200)
  exchange(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    const identity = identityOf(request);
    if (!isJson(request)) throw invalid();
    try {
      validateRawLedgerBody(request.rawBody, exchangeFields);
      // JSON.parse 会把部分小数舍入为整数，用原始数值字面量校验。
      if (!/^\s*\{\s*"(?:[^"\\]|\\.)+"\s*:\s*[1-9][0-9]*\s*\}\s*$/.test(request.rawBody!.toString('utf8'))) throw invalid();
    } catch {
      throw invalid();
    }
    const points = (body as { points?: unknown }).points;
    if (typeof points !== 'number' || !Number.isSafeInteger(points)) throw invalid();
    return this.game.exchange(identity, ledgerIdempotencyKey(key), points);
  }

  @Delete('buildings/:id')
  demolish(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown, @Param('id') id: string) {
    const identity = identityOf(request);
    if (hasBody(request) || !isGameId(id)) throw invalid();
    return this.game.demolish(identity, ledgerIdempotencyKey(key), id);
  }

  @Post('citizens/:id/residence')
  @HttpCode(200)
  residence(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown, @Param('id') id: string) {
    const identity = identityOf(request);
    if (hasBody(request) || !isGameId(id)) throw invalid();
    return this.game.residence(identity, ledgerIdempotencyKey(key), id);
  }

  @Put('citizens/:id/job')
  job(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown, @Param('id') id: string, @Body() body: unknown) {
    const identity = identityOf(request);
    if (!isGameId(id) || !isJson(request)) throw invalid();
    try {
      validateRawLedgerBody(request.rawBody, jobFields);
    } catch {
      throw invalid();
    }
    const { buildingId } = body as { buildingId?: unknown };
    if (buildingId !== null && !isGameId(buildingId)) throw invalid();
    return this.game.job(identity, ledgerIdempotencyKey(key), id, buildingId);
  }

  @Post('collect')
  @HttpCode(200)
  collect(@Req() request: GameRequest, @Headers('idempotency-key') key: unknown) {
    const identity = identityOf(request);
    if (hasBody(request)) throw invalid();
    return this.game.collect(identity, ledgerIdempotencyKey(key));
  }
}
