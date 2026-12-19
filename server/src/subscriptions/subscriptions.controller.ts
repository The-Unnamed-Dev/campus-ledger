import {
  Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Patch, Post, Req, Res,
} from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import {
  invalidSubscription, readSubscriptionDeletion, readSubscriptionDraft, readSubscriptionPatch, readSubscriptionVersion,
} from './subscription-input.js';
import { SubscriptionsService } from './subscriptions.service.js';

interface SubscriptionRequest extends AuthenticatedRequest {
  originalUrl: string;
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
}

function identityOf(request: AuthenticatedRequest) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  return request.identity;
}

function queryOf(request: SubscriptionRequest): URLSearchParams {
  const index = request.originalUrl.indexOf('?');
  return new URLSearchParams(index < 0 ? '' : request.originalUrl.slice(index + 1));
}

function rejectQuery(request: SubscriptionRequest) {
  if (queryOf(request).size !== 0) throw invalidSubscription();
}

function rejectBody(request: SubscriptionRequest) {
  const length = request.headers['content-length'];
  if (request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')) {
    throw invalidSubscription();
  }
}

const SUBSCRIPTION_ID = /^[a-f0-9]{32}$/;

function subscriptionId(value: string): string {
  if (!SUBSCRIPTION_ID.test(value)) throw invalidSubscription();
  return value;
}

@Controller('subscriptions')
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Get()
  list(@Req() request: SubscriptionRequest) {
    const identity = identityOf(request);
    rejectQuery(request);
    rejectBody(request);
    return this.subscriptions.list(identity);
  }

  @Post()
  async create(@Req() request: SubscriptionRequest, @Body() body: unknown,
    @Res({ passthrough: true }) response: Pick<ServerResponse, 'statusCode'>) {
    const identity = identityOf(request);
    rejectQuery(request);
    const { subscription, replayed } = await this.subscriptions.create(identity, readSubscriptionDraft(body));
    // 重放返回 200，首次创建由框架返回 201。
    if (replayed) response.statusCode = HttpStatus.OK;
    return subscription;
  }

  @Patch(':id')
  update(@Req() request: SubscriptionRequest, @Param('id') id: string, @Body() body: unknown) {
    const identity = identityOf(request);
    rejectQuery(request);
    return this.subscriptions.update(identity, subscriptionId(id), readSubscriptionPatch(body));
  }

  @Post(':id/delete')
  @HttpCode(HttpStatus.OK)
  softDelete(@Req() request: SubscriptionRequest, @Param('id') id: string, @Body() body: unknown) {
    const identity = identityOf(request);
    rejectQuery(request);
    return this.subscriptions.softDelete(identity, subscriptionId(id), readSubscriptionDeletion(body));
  }

  @Delete(':id')
  @HttpCode(200)
  cancel(@Req() request: SubscriptionRequest, @Param('id') id: string,
    @Headers('x-subscription-version') version: unknown) {
    const identity = identityOf(request);
    rejectQuery(request);
    rejectBody(request);
    return this.subscriptions.cancel(identity, subscriptionId(id), readSubscriptionVersion(version));
  }
}

@Controller('reminders')
export class SubscriptionRemindersController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Post('subscription-reminders/evaluate')
  @HttpCode(200)
  evaluate(@Req() request: SubscriptionRequest) {
    const identity = identityOf(request);
    rejectQuery(request);
    rejectBody(request);
    return this.subscriptions.evaluate(identity);
  }
}
