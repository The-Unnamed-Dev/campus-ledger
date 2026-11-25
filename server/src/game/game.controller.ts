import { BadRequestException, Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { GameService } from './game.service.js';

interface GameRequest extends AuthenticatedRequest {
  originalUrl: string;
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
}

const invalid = () => new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '请求参数不合法' });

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
    const length = request.headers['content-length'];
    if (request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')) throw invalid();
    return this.game.campus(identity);
  }

  @Post('builds/sync')
  @HttpCode(200)
  sync(@Req() request: GameRequest, @Body() body: unknown) {
    const identity = identityOf(request);
    // 无请求体；只容忍空对象，其余一律拒绝，避免客户端以为可以指定账目。
    if (body !== undefined && !(typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0)) {
      throw invalid();
    }
    return this.game.sync(identity);
  }
}
