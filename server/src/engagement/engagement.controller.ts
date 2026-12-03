import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { PointsService } from './points.service.js';
import { checkInInput, invalidEngagement } from './rules.js';

type Request = AuthenticatedRequest & { originalUrl: string; headers: Record<string, unknown> };
function identity(request: Request) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}
function query(request: Request, read: boolean) {
  if (read && (request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0'))) throw invalidEngagement();
  return new URLSearchParams(request.originalUrl.split('?').slice(1).join('?'));
}

@Controller('engagement')
export class EngagementController {
  constructor(private readonly points: PointsService) {}
  @Get('summary')
  summary(@Req() request: Request) {
    const owner = identity(request);
    if (query(request, true).size) throw invalidEngagement();
    return this.points.summary(owner);
  }
  @Post('check-ins')
  @HttpCode(200)
  checkIn(@Req() request: Request, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    const owner = identity(request);
    if (query(request, false).size) throw invalidEngagement();
    return this.points.checkIn(owner, ledgerIdempotencyKey(key), checkInInput(body));
  }
  @Get('imports/:batchId')
  importReward(@Req() request: Request, @Param('batchId') batchId: string) {
    const owner = identity(request);
    if (query(request, true).size || !/^[a-f0-9]{32}$/.test(batchId)) throw invalidEngagement();
    return this.points.importReward(owner, batchId);
  }
  @Get('points/entries')
  entries(@Req() request: Request) {
    const owner = identity(request), values = query(request, true);
    if ([...values.keys()].some(key => !['limit', 'cursor'].includes(key)) || values.getAll('limit').length > 1 || values.getAll('cursor').length > 1) throw invalidEngagement();
    const limit = values.get('limit') ?? '20', cursor = values.get('cursor') ?? undefined;
    if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit) || cursor === '') throw invalidEngagement();
    return this.points.entries(owner, Number(limit), cursor, request.headers['x-points-entry-reasons'] === 'campus_season');
  }
}
