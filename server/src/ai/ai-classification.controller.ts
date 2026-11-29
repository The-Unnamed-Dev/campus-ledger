import { Body, Controller, Get, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { rejectQueryBody, type QueryRequestLike } from '../common/http/query-body.js';
import { classificationKey, invalidClassification, parseClassification } from './ai-classification-input.js';
import { AiClassificationStore } from './ai-classification.store.js';

type JobRequest = AuthenticatedRequest & QueryRequestLike & { originalUrl: string; method: string; headers: { 'content-type'?: string } };
function identityOf(request: JobRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  if (request.method === 'GET') rejectQueryBody(request);
  if (request.originalUrl.includes('?')) throw invalidClassification();
  return request.identity;
}

@Controller('ai/classification-jobs')
export class AiClassificationController {
  constructor(private readonly store: AiClassificationStore) {}
  @Get('latest')
  latest(@Req() request: JobRequest) { return this.store.latest(identityOf(request)); }
  @Get(':operationId')
  get(@Req() request: JobRequest, @Param('operationId') key: string) {
    return this.store.get(identityOf(request), classificationKey(key));
  }
  @Put(':operationId')
  async accept(@Req() request: JobRequest, @Param('operationId') key: string, @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse) {
    const result = await this.store.accept(identityOf(request), classificationKey(key), parseClassification(body));
    response.statusCode = ['queued', 'running'].includes(result.status) ? 202 : 200;
    return result;
  }
  @Post(':operationId/cancel')
  async cancel(@Req() request: JobRequest, @Param('operationId') key: string, @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse) {
    const identity = identityOf(request);
    if (body === undefined) rejectQueryBody(request);
    else if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw invalidClassification();
    if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) throw invalidClassification();
    const result = await this.store.cancel(identity, classificationKey(key));
    response.statusCode = 200;
    return result;
  }
}
