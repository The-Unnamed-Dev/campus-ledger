import { BadRequestException, Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { GameService } from './game.service.js';

interface GameRequest extends AuthenticatedRequest {
  originalUrl: string;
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

function identityOf(request: GameRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  // 这两个接口都不接受查询参数。
  if (request.originalUrl.includes('?')) throw invalid();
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
}
