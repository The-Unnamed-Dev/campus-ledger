
import { Body, Controller, Get, Param, Put, Query, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import {
  conversationCursorOf, conversationIdOf, invalidConversationRequest, operationCursorOf, operationKeyOf,
  parseConversationOpen, parseQuestion,
} from './ai-conversation-input.js';
import { AiConversationService } from './ai-conversation.service.js';
import { AiConversationStore } from './ai-conversation.store.js';

type ConversationRequest = AuthenticatedRequest & { originalUrl: string };

function identityOf(request: ConversationRequest, queryAllowed = false) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  if (!queryAllowed && request.originalUrl.includes('?')) throw invalidConversationRequest();
  return request.identity;
}

@Controller('ai/conversations')
export class AiConversationController {
  constructor(private readonly store: AiConversationStore, private readonly conversations: AiConversationService) {}

  @Put('current')
  open(@Req() request: ConversationRequest, @Body() body: unknown) {
    return this.store.open(identityOf(request), parseConversationOpen(body));
  }

  @Get()
  list(@Req() request: ConversationRequest, @Query() query: unknown) {
    return this.store.list(identityOf(request, true), conversationCursorOf(query));
  }

  @Get(':conversationId/operations')
  history(@Req() request: ConversationRequest, @Param('conversationId') conversation: string, @Query() query: unknown) {
    return this.store.history(identityOf(request, true), conversationIdOf(conversation), operationCursorOf(query));
  }

  @Put(':conversationId/operations/:operationId')
  ask(@Req() request: ConversationRequest, @Param('conversationId') conversation: string,
    @Param('operationId') operation: string, @Body() body: unknown) {
    return this.conversations.ask(identityOf(request), conversationIdOf(conversation), operationKeyOf(operation), parseQuestion(body));
  }

  @Get(':conversationId/operations/:operationId')
  get(@Req() request: ConversationRequest, @Param('conversationId') conversation: string,
    @Param('operationId') operation: string) {
    return this.store.get(identityOf(request), conversationIdOf(conversation), operationKeyOf(operation));
  }

  @Put(':conversationId/operations/:operationId/cancel')
  cancel(@Req() request: ConversationRequest, @Param('conversationId') conversation: string,
    @Param('operationId') operation: string, @Body() body: unknown) {
    if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) {
      throw invalidConversationRequest();
    }
    return this.store.cancel(identityOf(request), conversationIdOf(conversation), operationKeyOf(operation));
  }
}
