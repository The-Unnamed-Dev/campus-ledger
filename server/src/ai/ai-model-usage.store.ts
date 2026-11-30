import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PointsService } from '../engagement/points.service.js';
import type { AiModelDispatch, AiQuestionOperation, Prisma } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_CLOCK } from './ai-authorization.service.js';
import type { AiInputAuthorization } from './ai-ledger-input.service.js';
import { AI_MAX_INPUT_TOKENS, AI_MAX_OUTPUT_TOKENS, type AiModelUsage } from './ai-model-client.js';
import type { AiModelCredential } from './ai-model-credentials.js';
import { AiTokenPricing, defaultTokenPrice, pointsForCost, projectCostRates, projectDailyBudget, tokenPrice, validRates } from './ai-token-pricing.js';

type Tx = Prisma.TransactionClient;
type BudgetEnvironment = 'development' | 'test' | 'production';
export type AiUsageScope = 'current_year' | 'additional_years' | 'classification_range' | 'credential_validation';
export type AiAdmissionFailure = 'budget_limit' | 'capacity_limit' | 'unavailable' | 'deadline' | 'points_insufficient';
type Admission = { credential: AiModelCredential; claimedAt: Date } | { reason: AiAdmissionFailure };
type Observation =
  | { dispatch: 'not_sent' }
  | { dispatch: Exclude<AiModelDispatch, 'not_sent'>; terminal: boolean; usage?: AiModelUsage };
interface UsageWindow {
  environment: BudgetEnvironment;
  from: Date;
  to: Date;
  model?: string;
  scope?: AiUsageScope;
}

@Injectable()
export class AiModelUsageStore {
  private readonly logger = new Logger(AiModelUsageStore.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: AiTokenPricing,
    private readonly points: PointsService,
    @Inject(AI_CLOCK) private readonly now: () => Date,
  ) {}

  async claim(tx: Tx, operation: AiQuestionOperation, snapshot: AiInputAuthorization,
    candidates: readonly AiModelCredential[], requestBytes: number): Promise<Admission> {
    if (!await this.points.hasQuestionMinimum(tx, snapshot.identity.userId)) return { reason: 'points_insufficient' };
    return this.claimShared(tx, operation, snapshot.identity.userId,
      snapshot.years.length === 1 ? 'current_year' : 'additional_years', candidates, requestBytes);
  }

  async claimClassification(tx: Tx, operation: { id: string; expiresAt: Date }, userId: string,
    candidates: readonly AiModelCredential[], requestBytes: number): Promise<Admission> {
    if (!await this.points.hasClassificationReservation(tx, userId, operation.id)) return { reason: 'points_insufficient' };
    return this.claimShared(tx, operation, userId, 'classification_range', candidates, requestBytes);
  }

  private async claimShared(tx: Tx, operation: { id: string; expiresAt: Date }, userId: string, scope: AiUsageScope,
    candidates: readonly AiModelCredential[], requestBytes: number): Promise<Admission> {
    if (candidates.length === 0) return { reason: 'unavailable' };
    const environment = process.env.NODE_ENV;
    const cap = projectDailyBudget();
    const rates = projectCostRates();
    if ((environment !== 'development' && environment !== 'test' && environment !== 'production') || !cap || !rates) {
      this.logger.warn('AI_MODEL_BUDGET_UNAVAILABLE');
      return { reason: 'unavailable' };
    }

    // One lock per environment serializes slot allocation and the budget check across instances.
    await tx.$executeRaw`INSERT INTO ai_model_budgets (environment) VALUES (${environment})
      ON DUPLICATE KEY UPDATE environment = environment`;
    const { lastSlot } = await tx.aiModelBudget.findUniqueOrThrow({ where: { environment } });
    const now = this.now();
    if (operation.expiresAt <= now) return { reason: 'deadline' };

    const busy = await tx.aiModelCall.findMany({
      where: { environment, dispatch: { not: 'not_sent' }, leaseUntil: { gt: now } },
      select: { slot: true, credentialLeaseKey: true },
    });
    const available = candidates.map(credential => ({
      credential,
      // Used only for server-side lease exclusion, including when the same key is moved between slots.
      leaseKey: createHash('sha256').update(credential.key).digest('hex'),
    })).filter(({ credential, leaseKey }) => !busy.some(row =>
      row.slot === credential.slot || row.credentialLeaseKey === leaseKey));
    const selected = available.find(({ credential }) => credential.slot > lastSlot) ?? available[0];
    if (!selected) {
      this.logger.warn('AI_MODEL_CAPACITY_LIMIT');
      return { reason: 'capacity_limit' };
    }
    const { credential, leaseKey } = selected;
    const price = await this.pricing.resolve(credential.model, now) ?? defaultTokenPrice(credential.model, now);
    if (!price || !/^[A-Za-z0-9_.:-]{1,64}$/.test(price.version) || !validRates(price.rates)) {
      this.logger.warn('AI_MODEL_PRICE_UNAVAILABLE');
      return { reason: 'unavailable' };
    }

    const budgetDay = businessDateAt(now);
    const maximumInputRate = Math.max(rates.cached, rates.uncached);
    const reserve = BigInt(AI_MAX_INPUT_TOKENS) * BigInt(maximumInputRate) + BigInt(AI_MAX_OUTPUT_TOKENS) * BigInt(rates.output);
    const previous = await tx.aiModelCall.aggregate({ where: { environment, budgetDay }, _sum: { budgetCharge: true } });
    const occupied = previous._sum.budgetCharge ?? 0n;
    if (occupied + reserve > cap) {
      this.logger.warn('AI_MODEL_BUDGET_LIMIT');
      return { reason: 'budget_limit' };
    }

    // Admission uses an estimate. User settlement and the platform budget use their own metering rules.
    if (scope !== 'classification_range') {
      const estimatedInputTokens = Math.ceil(requestBytes / 4);
      const inputRate = Math.max(price.rates.cached, price.rates.uncached);
      const estimate = pointsForCost(BigInt(estimatedInputTokens) * BigInt(inputRate));
      const reserved = await this.points.reserveQuestion(tx, userId, operation.id, estimate, operation.expiresAt);
      if (reserved !== 'reserved') return { reason: reserved === 'insufficient' ? 'points_insufficient' : reserved };
    }
    await tx.aiModelCall.create({ data: {
      operationId: operation.id, environment, model: credential.model, provider: credential.provider,
      scope, budgetDay, slot: credential.slot, credentialLeaseKey: leaseKey, claimedAt: now,
      leaseUntil: operation.expiresAt, dispatch: 'possible', priceVersion: price.version,
      quoteCached: price.rates.cached, quoteUncached: price.rates.uncached, quoteOutput: price.rates.output,
      costCached: rates.cached, costUncached: rates.uncached, costOutput: rates.output, budgetCharge: reserve,
    } });
    await tx.aiModelBudget.update({ where: { environment }, data: { lastSlot: credential.slot } });
    if (occupied * 5n < cap * 4n && (occupied + reserve) * 5n >= cap * 4n) this.logger.warn('AI_MODEL_BUDGET_THRESHOLD');
    return { credential, claimedAt: now };
  }

  async hasLiveCall(tx: Tx, userId: string, now = this.now()): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ operation_id: string }>>`
      SELECT mc.operation_id FROM ai_model_calls mc
      LEFT JOIN ai_question_operations op ON op.id = mc.operation_id
      LEFT JOIN ai_conversations conv ON conv.id = op.conversation_id
      LEFT JOIN ai_classification_batches batch ON batch.id = mc.operation_id
      LEFT JOIN ai_classification_jobs job ON job.id = batch.job_id
      WHERE (conv.user_id = ${userId} OR job.user_id = ${userId}) AND mc.dispatch <> 'not_sent' AND mc.lease_until > ${now} LIMIT 1`;
    return rows.length > 0;
  }

  async observe(operationId: string, observation: Observation): Promise<void> {
    try {
      await this.writeObservation(operationId, observation);
    } catch {
      this.logger.warn('AI_MODEL_USAGE_WRITE_UNCONFIRMED');
      throw new ServiceUnavailableException();
    }
  }

  /** Caller has established that the original holder did not hand this call to the transport. */
  markNotSent(tx: Tx, operationId: string) {
    const now = this.now();
    return tx.aiModelCall.updateMany({
      where: { operationId, observedAt: null },
      data: { dispatch: 'not_sent', budgetCharge: 0n, leaseUntil: now, observedAt: now },
    });
  }

  private async writeObservation(operationId: string, observation: Observation): Promise<void> {
    const recorded = await this.prisma.aiModelCall.findUniqueOrThrow({ where: { operationId } });
    if (recorded.observedAt) return;
    if (observation.dispatch === 'not_sent') {
      await this.markNotSent(this.prisma, operationId);
      return;
    }

    const now = this.now();
    const where = { operationId, observedAt: null };
    const { inputTokens, outputTokens, cachedInputTokens, invalid } = observation.usage ?? {};
    const cached = cachedInputTokens ?? (inputTokens === 0 ? 0 : undefined);
    const complete = !invalid && inputTokens !== undefined && outputTokens !== undefined && cached !== undefined;
    const estimatedCost = complete ? tokenPrice({
      cached: recorded.costCached, uncached: recorded.costUncached, output: recorded.costOutput,
    }, inputTokens, cached, outputTokens) : null;
    const quotePoints = complete ? pointsForCost(tokenPrice({
      cached: recorded.quoteCached, uncached: recorded.quoteUncached, output: recorded.quoteOutput,
    }, inputTokens, cached, outputTokens)) : 0n;
    const changed = await this.prisma.aiModelCall.updateMany({
      where, data: {
        dispatch: observation.dispatch, observedAt: now, usageStatus: invalid ? 'invalid' : complete ? 'complete' : 'missing',
        inputTokens, outputTokens, cachedInputTokens, quotePoints, estimatedCost,
        budgetCharge: (observation.terminal ? estimatedCost : null) ?? recorded.budgetCharge,
        ...(observation.terminal && { leaseUntil: now }),
      },
    });
    if (changed.count && !complete) this.logger.warn(invalid ? 'AI_MODEL_USAGE_INVALID' : 'AI_MODEL_USAGE_MISSING');
  }

  /** For internal settlement in #140, read this in the transaction that validates the successful answer. */
  quote(tx: Tx, operationId: string) {
    return tx.aiModelCall.findUnique({
      where: { operationId }, select: { quotePoints: true, priceVersion: true, usageStatus: true },
    });
  }

  /** Internal operational reporting. Only the opaque operation identifier is needed for reconciliation. */
  forOperation(operationId: string) {
    return this.prisma.aiModelCall.findUnique({
      where: { operationId }, omit: { credentialLeaseKey: true },
    });
  }

  summarize({ environment, from, to, model, scope }: UsageWindow) {
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      throw new ServiceUnavailableException('无效的小禾用量查询时间范围');
    }
    return this.prisma.aiModelCall.groupBy({
      by: ['environment', 'model', 'scope', 'dispatch', 'usageStatus'],
      where: { environment, claimedAt: { gte: from, lt: to }, model, scope, dispatch: { not: 'not_sent' } },
      _count: { _all: true, inputTokens: true, outputTokens: true, cachedInputTokens: true },
      _sum: { inputTokens: true, outputTokens: true, cachedInputTokens: true, estimatedCost: true, budgetCharge: true },
    });
  }
}
