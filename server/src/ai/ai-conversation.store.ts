
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Identity } from '../auth/session.service.js';
import { PointsService } from '../engagement/points.service.js';
import type { AiConversation, AiQuestionOperation, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { type AiQuestion, unknownConversation } from './ai-conversation-input.js';
import { AiDecision, parseYearList } from './ai-input.js';
import { AiLedgerInputService, type AiInputAuthorization, type AiStoredTurn } from './ai-ledger-input.service.js';
import { AiModelCredentials } from './ai-model-credentials.js';
import type { AiModelFailure, AiModelOutcome, AiModelUsage } from './ai-model-client.js';
import { type AiAdmissionFailure, AiModelUsageStore } from './ai-model-usage.store.js';

type Tx = Prisma.TransactionClient;
export type AiOperationFailure = AiModelFailure | AiAdmissionFailure | 'authorization_lost' | 'years_required' | 'output_limit';
type OperationOutcome = { reason: AiOperationFailure; usage?: AiModelUsage };
type ModelReply = Exclude<AiModelOutcome, { kind: 'failure' }>;

class AiSettlementDeadline extends AiDecision {}

const PAGE_SIZE = 20;
const DEADLINE_MS = 90_000;

function id() {
  return randomBytes(16).toString('hex');
}

function dateRange(row: AiQuestionOperation) {
  return row.startOn !== null && row.endOn !== null ? { startOn: row.startOn, endOn: row.endOn } : null;
}

function reportedTokens(usage?: AiModelUsage) {
  return { inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens };
}

function conversationView(row: AiConversation) {
  return { id: row.id, createdAt: row.createdAt };
}

function basis(row: AiQuestionOperation) {
  if (!row.businessMonth || row.authorizedYears === null) throw new ServiceUnavailableException();
  const range = dateRange(row);
  const years = parseYearList(row.authorizedYears).filter(year =>
    range === null || (year >= Number(range.startOn.slice(0, 4)) && year <= Number(range.endOn.slice(0, 4))));
  return { month: row.businessMonth, years, dateRange: range };
}

export function operationView(row: AiQuestionOperation) {
  const status = row.state === 'preparing' || row.state === 'sending' ? 'pending' : row.state;
  const receipt = row.pointsSettlement;
  const stored = receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt : undefined;
  const partial = row.reason === 'output_limit' && stored !== undefined && row.answer !== null;
  const reasoning = stored?.content === 'reasoning';
  return {
    operationId: row.operationKey, position: row.position, status, reason: row.reason, question: row.question,
    dateRange: dateRange(row), createdAt: row.createdAt, expiresAt: row.expiresAt, completedAt: row.completedAt,
    answer: status === 'succeeded' || partial ? { text: row.answer, basis: basis(row), ...(reasoning && { kind: 'reasoning' }) } : null,
    ...(stored && { points: { businessDay: stored.businessDay, quoted: stored.quoted,
      charged: stored.charged, covered: stored.covered }, model: row.modelName }),
  };
}

@Injectable()
export class AiConversationStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AiAuthorizationService,
    private readonly ledger: AiLedgerInputService,
    private readonly credentials: AiModelCredentials,
    private readonly modelUsage: AiModelUsageStore,
    private readonly points: PointsService,
    @Inject(AI_CLOCK) private readonly now: () => Date,
  ) {}

  open(identity: Identity, foregroundRevision: string) {
    return this.authorization.write(identity, async tx => {
      await this.authorization.requireScope(tx, identity, foregroundRevision);
      const key = { ...identity, foregroundRevision };
      const existing = await tx.aiConversation.findUnique({ where: { userId_sessionId_foregroundRevision: key } });
      return conversationView(existing ?? await tx.aiConversation.create({
        data: { id: id(), ...key, createdAt: this.now() },
      }));
    });
  }

  list(identity: Identity, before?: string) {
    return this.authorization.write(identity, async tx => {
      const cursor = before && await this.conversation(tx, identity, before);
      const rows = await tx.aiConversation.findMany({
        where: {
          userId: identity.userId,
          OR: cursor ? [{ createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } }] : undefined,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: PAGE_SIZE + 1,
      });
      const page = rows.slice(0, PAGE_SIZE);
      return { items: page.map(conversationView), nextBefore: rows.length > PAGE_SIZE ? page.at(-1)?.id : null };
    });
  }

  history(identity: Identity, conversationId: string, before?: number) {
    return this.authorization.write(identity, async tx => {
      await this.conversation(tx, identity, conversationId);
      const rows = await tx.aiQuestionOperation.findMany({
        where: { conversationId, state: 'succeeded', position: before === undefined ? undefined : { lt: before } },
        orderBy: { position: 'desc' }, take: PAGE_SIZE + 1,
      });
      const page = rows.slice(0, PAGE_SIZE);
      return { items: page.map(operationView), nextBefore: rows.length > PAGE_SIZE ? page.at(-1)?.position : null };
    });
  }

  get(identity: Identity, conversationId: string, operationKey: string) {
    return this.authorization.write(identity, async tx => {
      const conversation = await this.conversation(tx, identity, conversationId);
      const operation = await this.operation(tx, conversation, operationKey);
      if (conversation.sessionId !== identity.sessionId && operation.state !== 'succeeded' && operation.pointsSettlement === null) {
        throw unknownConversation();
      }
      await this.expire(tx, identity.userId, this.now());
      return operationView(await this.operation(tx, conversation, operationKey));
    });
  }

  cancel(identity: Identity, conversationId: string, operationKey: string) {
    return this.authorization.write(identity, async tx => {
      const conversation = await this.conversation(tx, identity, conversationId, true);
      const operation = await this.operation(tx, conversation, operationKey);
      const now = this.now();
      await this.expire(tx, identity.userId, now);
      const cancelled = await tx.aiQuestionOperation.updateMany({
        where: { id: operation.id, state: { in: ['preparing', 'sending'] }, expiresAt: { gt: now } },
        data: { state: 'cancelled', completedAt: now },
      });
      if (cancelled.count) await this.points.releaseQuestion(tx, identity.userId, operation.id);
      return operationView(await this.operation(tx, conversation, operationKey));
    });
  }

  accept(identity: Identity, conversationId: string, operationKey: string, input: AiQuestion) {
    return this.authorization.write(identity, async tx => {
      const conversation = await this.conversation(tx, identity, conversationId, true);
      const now = this.now();
      await this.expire(tx, identity.userId, now);
      const dates = { startOn: input.dateRange?.startOn ?? null, endOn: input.dateRange?.endOn ?? null };
      const previous = await tx.aiQuestionOperation.findUnique({
        where: { conversationId_operationKey: { conversationId, operationKey } },
      });
      if (previous) {
        if (previous.question !== input.question || previous.startOn !== dates.startOn || previous.endOn !== dates.endOn) {
          throw new AiDecision({ code: 'IDEMPOTENCY_CONFLICT', message: '原问答操作的提问或日期范围已变更' }, 409);
        }
        return { isNew: false, conversation, operation: previous };
      }

      await this.authorization.requireScope(tx, identity, conversation.foregroundRevision);
      const active = await tx.aiQuestionOperation.findFirst({
        where: { conversation: { userId: identity.userId }, state: { in: ['preparing', 'sending'] } }, select: { id: true },
      });
      const classification = await tx.aiClassificationJob.findFirst({ where: { userId: identity.userId, state: { in: ['queued', 'running'] } }, select: { id: true } });
      if (active || classification || await this.modelUsage.hasLiveCall(tx, identity.userId, now)) {
        throw new AiDecision({ code: 'REQUEST_IN_PROGRESS', message: '请等待当前问答完成' }, 409);
      }

      const tail = await tx.aiQuestionOperation.findFirst({
        where: { conversationId }, orderBy: { position: 'desc' }, select: { position: true },
      });
      const operation = await tx.aiQuestionOperation.create({
        data: {
          id: id(), conversationId, operationKey, position: (tail?.position ?? 0) + 1, question: input.question,
          ...dates, state: 'preparing', createdAt: now, expiresAt: new Date(now.getTime() + DEADLINE_MS),
        },
      });
      return { isNew: true, conversation, operation };
    });
  }

  turns(identity: Identity, conversation: AiConversation, operation: AiQuestionOperation): Promise<AiStoredTurn[]> {
    return this.authorization.write(identity, async tx => {
      const rows = await tx.aiQuestionOperation.findMany({
        where: { conversationId: conversation.id, state: 'succeeded', position: { lt: operation.position } },
        orderBy: { position: 'asc' },
      });
      return rows.map(row => {
        if (row.answer === null || !row.consentRevision || !row.businessMonth || row.authorizedYears === null) {
          throw new ServiceUnavailableException();
        }
        return {
          question: row.question, answer: row.answer,
          authorization: {
            identity, foregroundRevision: conversation.foregroundRevision, consentRevision: row.consentRevision,
            month: row.businessMonth, years: parseYearList(row.authorizedYears),
          },
        };
      });
    });
  }

  claim(identity: Identity, operation: AiQuestionOperation, snapshot: AiInputAuthorization, requestBytes: number) {
    return this.authorization.write(identity, async tx => {
      const current = await tx.aiQuestionOperation.findUnique({ where: { id: operation.id }, select: { state: true } });
      if (current?.state !== 'preparing') return null;
      const candidates = await this.credentials.candidates(tx);
      const admission = candidates.length === 0 ? { reason: 'unavailable' as const } :
        await this.modelUsage.claim(tx, operation, snapshot, candidates, requestBytes);
      if ('reason' in admission) {
        const now = this.now();
        await this.setFailure(tx, identity.userId, operation, { reason: admission.reason }, now);
        await this.expire(tx, identity.userId, now);
        return null;
      }
      const { credential, claimedAt } = admission;
      const updated = await tx.aiQuestionOperation.updateMany({
        where: { id: operation.id, state: 'preparing', expiresAt: { gt: claimedAt } },
        data: {
          state: 'sending', configVersion: credential.version, sendClaimedAt: claimedAt,
          providerId: credential.provider, modelName: credential.model,
          consentRevision: snapshot.consentRevision, businessMonth: snapshot.month, authorizedYears: [...snapshot.years],
        },
      });
      if (updated.count !== 1) throw new ServiceUnavailableException();
      return credential;
    });
  }

  async canHandoff(tx: Tx, operation: AiQuestionOperation): Promise<void> {
    const row = await tx.aiQuestionOperation.findUnique({
      where: { id: operation.id }, select: { state: true, expiresAt: true },
    });
    if (row?.state !== 'sending' || row.expiresAt <= this.now() || !this.credentials.enabled()) {
      throw new AiDecision({ code: 'SERVICE_UNAVAILABLE', message: '小禾本轮问答已停止' }, 503);
    }
  }

  checkInFlight(identity: Identity, operation: AiQuestionOperation, snapshot: AiInputAuthorization, publish?: () => void) {
    return this.authorization.write(identity, async tx => {
      await this.ledger.authorizeResult(tx, snapshot);
      const current = await tx.aiQuestionOperation.findUnique({
        where: { id: operation.id }, select: { state: true, expiresAt: true },
      });
      const active = current?.state === 'sending' && current.expiresAt > this.now();
      if (active) publish?.();
      return active;
    });
  }

  saveAnswer(identity: Identity, operation: AiQuestionOperation, snapshot: AiInputAuthorization, reply: ModelReply) {
    return this.authorization.write(identity, async tx => {
      await this.ledger.authorizeResult(tx, snapshot);
      const now = this.now();
      const current = await tx.aiQuestionOperation.findUniqueOrThrow({ where: { id: operation.id } });
      if (current.state !== 'sending' || current.expiresAt <= now) {
        await this.expire(tx, identity.userId, now);
        await this.updateTerminalUsage(tx, operation.id, reply.usage);
        return operationView(await tx.aiQuestionOperation.findUniqueOrThrow({ where: { id: operation.id } }));
      }
      const quote = await this.modelUsage.quote(tx, operation.id);
      if (!quote || quote.quotePoints === null) throw new ServiceUnavailableException();
      if (reply.kind === 'incomplete' && quote.usageStatus !== 'complete') {
        await this.setFailure(tx, identity.userId, operation, { reason: 'output_limit', usage: reply.usage }, now);
        return operationView(await tx.aiQuestionOperation.findUniqueOrThrow({ where: { id: operation.id } }));
      }
      const complete = reply.kind === 'answer';
      const receipt = await this.points.settleQuestion(tx, identity.userId, operation.id, quote.quotePoints, complete);
      if (!receipt) throw new ServiceUnavailableException();
      const { expiresAt: reservationDeadline, ...settlement } = receipt;
      const deadline = current.expiresAt < reservationDeadline ? current.expiresAt : reservationDeadline;
      const completedAt = this.now();
      if (deadline <= completedAt) throw new AiSettlementDeadline('小禾本轮问答已到期', 503);

      const row = await tx.aiQuestionOperation.update({
        where: { id: operation.id },
        data: { state: complete ? 'succeeded' : 'failed', reason: complete ? null : 'output_limit',
          answer: reply.text ?? null, completedAt, ...reportedTokens(reply.usage),
          pointsSettlement: { ...settlement, content: !complete && reply.reasoning ? 'reasoning' : 'answer' } },
      });
      // A slow answer write can cross the deadline after points have been staged.
      if (await this.points.questionDeadlineReached(tx, deadline) || deadline <= this.now()) {
        throw new AiSettlementDeadline('小禾本轮问答已到期', 503);
      }
      return operationView(row);
    }).catch((error: unknown) => {
      if (!(error instanceof AiSettlementDeadline)) throw error;
      return this.finish(identity.userId, operation, { reason: 'outcome_unknown', usage: reply.usage });
    });
  }

  async finish(userId: string, operation: AiQuestionOperation, outcome: OperationOutcome) {
    try {
      return await this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        const now = this.now();
        await this.setFailure(tx, userId, operation, outcome, now);
        await this.expire(tx, userId, now);
        await this.updateTerminalUsage(tx, operation.id, outcome.usage);
        return operationView(await tx.aiQuestionOperation.findUniqueOrThrow({ where: { id: operation.id } }));
      }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  private async conversation(tx: Tx, identity: Identity, conversationId: string, originalSession = false) {
    const row = await tx.aiConversation.findFirst({
      where: { id: conversationId, userId: identity.userId, sessionId: originalSession ? identity.sessionId : undefined },
    });
    if (!row) throw unknownConversation();
    return row;
  }

  private async operation(tx: Tx, conversation: AiConversation, key: string) {
    const row = await tx.aiQuestionOperation.findUnique({
      where: { conversationId_operationKey: { conversationId: conversation.id, operationKey: key } },
    });
    if (!row) throw unknownConversation();
    return row;
  }

  /** Shared account recovery under the caller's user lock; never sends another model request. */
  recoverExpired(tx: Tx, userId: string) { return this.expire(tx, userId, this.now()); }

  private async expire(tx: Tx, userId: string, now: Date) {
    const rows = await tx.aiQuestionOperation.findMany({
      where: { conversation: { userId }, state: { in: ['preparing', 'sending'] }, expiresAt: { lte: now } },
      select: { id: true, state: true },
    });
    for (const row of rows) {
      await tx.aiQuestionOperation.update({ where: { id: row.id }, data: {
        state: row.state === 'preparing' ? 'failed' : 'unknown',
        reason: row.state === 'preparing' ? 'deadline' : 'outcome_unknown', completedAt: now,
      } });
      await this.points.releaseQuestion(tx, userId, row.id);
    }
  }

  private async setFailure(tx: Tx, userId: string, operation: AiQuestionOperation, outcome: OperationOutcome, now: Date) {
    const changed = await tx.aiQuestionOperation.updateMany({
      where: { id: operation.id, state: { in: ['preparing', 'sending'] }, expiresAt: { gt: now } },
      data: {
        state: outcome.reason === 'outcome_unknown' ? 'unknown' : 'failed',
        reason: outcome.reason, completedAt: now, ...reportedTokens(outcome.usage),
      },
    });
    if (changed.count) await this.points.releaseQuestion(tx, userId, operation.id);
  }

  private async updateTerminalUsage(tx: Tx, operationId: string, usage?: AiModelUsage) {
    if (usage) {
      await tx.aiQuestionOperation.updateMany({
        where: { id: operationId, state: { in: ['cancelled', 'unknown', 'failed'] }, inputTokens: null, outputTokens: null },
        data: reportedTokens(usage),
      });
    }
  }
}
