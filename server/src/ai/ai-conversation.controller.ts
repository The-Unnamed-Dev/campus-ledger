
import { Body, Controller, Get, Param, Put, Query, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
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

  @Put(':conversationId/operations/:operationId/stream')
  async stream(@Req() request: ConversationRequest, @Param('conversationId') conversation: string,
    @Param('operationId') operation: string, @Body() body: unknown, @Res() response: ServerResponse) {
    const identity = identityOf(request);
    const conversationId = conversationIdOf(conversation), operationKey = operationKeyOf(operation);
    const input = parseQuestion(body);
    const emit = (event: 'delta' | 'result' | 'recover', data: object) => {
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) {
        response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store, no-transform');
        response.setHeader('X-Accel-Buffering', 'no');
      }
      if (response.writableLength > 256 * 1024) { response.end(); return; }
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await this.conversations.ask(identity, conversationId, operationKey, input, text => emit('delta', { text }));
      emit('result', result);
    } catch (error) {
      if (!response.headersSent && !response.destroyed) throw error;
      emit('recover', { operationId: operationKey });
    } finally {
      if (response.headersSent && !response.destroyed && !response.writableEnded) response.end();
    }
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
