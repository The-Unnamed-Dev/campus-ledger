
import { Inject, Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthProblem } from '../auth/auth-error.js';
import type { Identity } from '../auth/session.service.js';
import type { AiQuestionOperation } from '../generated/prisma/client.js';
import { AI_CLOCK } from './ai-authorization.service.js';
import { type AiQuestion, aiInputTooLarge } from './ai-conversation-input.js';
import { AiConversationStore, type AiOperationFailure, operationView } from './ai-conversation.store.js';
import { AiDecision } from './ai-input.js';
import { AiHandoffUnknown, type AiInputAuthorization, AiLedgerInputService } from './ai-ledger-input.service.js';
import { AI_REQUEST_BYTES, AiModelClient, type AiModelOutcome, serializeModelRequest } from './ai-model-client.js';
import { AiModelCredentials } from './ai-model-credentials.js';
import { AiModelUsageStore } from './ai-model-usage.store.js';
import { redactLedgerText } from './ai-redaction.js';

function failureReason(error: unknown): AiOperationFailure {
  if (error instanceof AiHandoffUnknown) return 'outcome_unknown';
  if (error instanceof AuthProblem) return 'authorization_lost';
  if (error instanceof AiDecision) {
    const response = error.getResponse() as { code: string };
    if (response.code === 'AI_INPUT_TOO_LARGE') return 'input_too_large';
    if (response.code === 'AI_YEARS_REQUIRED') return 'years_required';
    if (response.code === 'AI_AUTHORIZATION_CONFLICT' || response.code === 'AI_CONSENT_REQUIRED') {
      return 'authorization_lost';
    }
  }
  return 'unavailable';
}

@Injectable()
export class AiConversationService {
  constructor(
    private readonly store: AiConversationStore,
    private readonly ledger: AiLedgerInputService,
    private readonly client: AiModelClient,
    private readonly credentials: AiModelCredentials,
    private readonly modelUsage: AiModelUsageStore,
    @Inject(AI_CLOCK) private readonly now: () => Date,
  ) {}

  async ask(identity: Identity, conversationId: string, operationKey: string, input: AiQuestion,
    publish?: (text: string) => void) {
    const { isNew, conversation, operation } = await this.store.accept(identity, conversationId, operationKey, input);
    if (!isNew) return operationView(operation);
    if (!this.credentials.enabled()) return this.store.finish(identity.userId, operation, { reason: 'unavailable' });

    const knownIds = [identity.userId, identity.sessionId, conversationId, operationKey, operation.id];
    const redact = (value: string) => redactLedgerText(value, knownIds) ?? '';
    let prepared;
    let body: string;
    let requestBytes: number;
    try {
      const turns = await this.store.turns(identity, conversation, operation);
      prepared = await this.ledger.prepare(identity, conversation.foregroundRevision, redact(input.question),
        turns.map(turn => ({ ...turn, question: redact(turn.question), answer: redact(turn.answer) })), input.dateRange);
      body = serializeModelRequest(prepared.input, publish !== undefined);
      requestBytes = Buffer.byteLength(body, 'utf8');
      if (requestBytes > AI_REQUEST_BYTES) throw aiInputTooLarge();
    } catch (error) {
      return this.store.finish(identity.userId, operation, { reason: failureReason(error) });
    }

    // A failed acknowledgement of the claim can mean it committed. Surface the original key for recovery.
    const credential = await this.store.claim(identity, operation, prepared.authorization, requestBytes);
    if (!credential) return this.store.get(identity, conversationId, operationKey);

    const cancellation = new AbortController();
    let outcome: AiModelOutcome;
    try {
      outcome = await this.ledger.handoff(
        prepared,
        () => {
          const remainingMs = operation.expiresAt.getTime() - this.now().getTime();
          if (remainingMs <= 0) throw new Error('Operation expired before transport handoff');
          const forward = publish && (async (text: string) => {
            try {
              const active = await this.store.checkInFlight(identity, operation, prepared.authorization, () => publish(text));
              if (!active) cancellation.abort();
            } catch (error) {
              cancellation.abort(failureReason(error));
            }
          });
          const started = this.client.start(credential, body, remainingMs, cancellation.signal, forward);
          void this.watch(identity, operation, prepared.authorization, cancellation);
          return started;
        },
        tx => this.store.canHandoff(tx, operation),
      );
    } catch (error) {
      await this.modelUsage.observe(operation.id, error instanceof AiHandoffUnknown
        ? { dispatch: 'possible', terminal: false } : { dispatch: 'not_sent' });
      return this.store.finish(identity.userId, operation, { reason: failureReason(error) });
    } finally {
      if (!cancellation.signal.aborted) cancellation.abort();
    }

    const terminal = outcome.kind !== 'failure' || outcome.reason !== 'outcome_unknown';
    await this.modelUsage.observe(operation.id, {
      dispatch: terminal || (outcome.kind === 'failure' && outcome.responded) ? 'sent' : 'possible',
      terminal,
      usage: outcome.usage,
    });
    if (outcome.kind === 'failure') {
      if (outcome.reason === 'credentials_rejected') this.credentials.rejected(credential);
      const reason = cancellation.signal.reason === 'authorization_lost' ? 'authorization_lost' : outcome.reason;
      return this.store.finish(identity.userId, operation, { reason, usage: outcome.usage });
    }

    try {
      return await this.store.saveAnswer(identity, operation, prepared.authorization, outcome);
    } catch (error) {
      if (error instanceof AuthProblem || error instanceof AiDecision) {
        return this.store.finish(identity.userId, operation, { reason: failureReason(error), usage: outcome.usage });
      }
      // Never replace an uncertain answer commit with a new write. Poll the original operation.
      throw error;
    }
  }

  private async watch(identity: Identity, operation: AiQuestionOperation, snapshot: AiInputAuthorization,
    cancellation: AbortController) {
    try {
      for (;;) {
        await delay(1000, undefined, { signal: cancellation.signal, ref: false });
        if (!await this.store.checkInFlight(identity, operation, snapshot)) {
          cancellation.abort();
          return;
        }
      }
    } catch (error) {
      if (!cancellation.signal.aborted) cancellation.abort(failureReason(error));
    }
  }
}
