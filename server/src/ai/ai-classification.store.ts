import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { sha256 } from '../auth/auth-config.js';
import type { Identity } from '../auth/session.service.js';
import { PointsService } from '../engagement/points.service.js';
import type { EngagementClock } from '../engagement/activity.js';
import type { AiClassificationJob, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_CLASSIFICATION_CLOCK, AI_CLASSIFICATION_EXECUTOR_READY, activeClassification, classificationConflict, type ClassificationInput } from './ai-classification-input.js';
import { AiAuthorizationService } from './ai-authorization.service.js';
import { AiModelUsageStore } from './ai-model-usage.store.js';
import { AiDecision } from './ai-input.js';
import { AiConversationStore } from './ai-conversation.store.js';
import { AiModelCredentials } from './ai-model-credentials.js';
import { projectCostRates, projectDailyBudget } from './ai-token-pricing.js';

type Tx = Prisma.TransactionClient;
const id = () => randomBytes(16).toString('hex');
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const date = (value: Date) => value.toISOString().slice(0, 10);
const terminal = (job: AiClassificationJob) => !['queued', 'running'].includes(job.state);

@Injectable()
export class AiClassificationStore {
  private readonly logger = new Logger(AiClassificationStore.name);
  private recoveryCursor?: string;
  private recoveryCutoff?: Date;
  constructor(private readonly prisma: PrismaService, private readonly authorization: AiAuthorizationService,
    private readonly points: PointsService, private readonly usage: AiModelUsageStore, private readonly conversations: AiConversationStore,
    @Inject(AI_CLASSIFICATION_CLOCK) private readonly clock: EngagementClock,
    @Inject(AI_CLASSIFICATION_EXECUTOR_READY) private readonly executorReady: boolean,
    private readonly credentials: AiModelCredentials) {}

  private async view(tx: Tx, job: AiClassificationJob) {
    if (job.processedCount !== job.succeededCount + job.skippedCount || job.processedCount > job.totalCount || job.chargedPoints < 0n) {
      throw new ServiceUnavailableException();
    }
    const [count] = await tx.$queryRaw<Array<{ n: bigint }>>`
      SELECT COUNT(*) AS n FROM ai_classification_targets target
      JOIN ledger_entries entry ON entry.id = target.entry_id AND entry.user_id = ${job.userId}
      WHERE target.job_id = ${job.id} AND entry.category_id IS NULL`;
    const now = await this.clock(tx);
    if (!count || count.n > 4294967295n) throw new ServiceUnavailableException();
    return { operationId: job.operationKey, status: job.state, reason: job.reason,
      startOn: date(job.startOn), endOn: date(job.endOn), totalCount: job.totalCount,
      processedCount: job.processedCount, succeededCount: job.succeededCount, skippedCount: job.skippedCount,
      remainingCount: Number(count.n), remainingAsOf: now.toISOString(), chargedPoints: job.chargedPoints.toString(),
      createdAt: job.createdAt.toISOString(), updatedAt: job.updatedAt.toISOString(), completedAt: job.completedAt?.toISOString() ?? null };
  }

  private async owned(tx: Tx, userId: string, operationKey: string) {
    const job = await tx.aiClassificationJob.findUnique({ where: { userId_operationKey: { userId, operationKey } } });
    if (!job) throw new AiDecision({ code: 'NOT_FOUND', message: '分类任务不存在' }, 404);
    return job;
  }

  accept(identity: Identity, operationKey: string, input: ClassificationInput) {
    return this.authorization.write(identity, async tx => {
      const userId = identity.userId;
      const fingerprint = sha256(JSON.stringify(['classification:v1', input.startOn, input.endOn, input.consent]));
      const previous = await tx.aiClassificationJob.findUnique({ where: { userId_operationKey: { userId, operationKey } } });
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw classificationConflict('IDEMPOTENCY_CONFLICT', '请求标识与原分类范围不一致');
        return this.view(tx, previous);
      }
      // Admission remains independently gated from query, cancellation and recovery.
      if (!this.executorReady || process.env.AI_CLASSIFICATION_ENABLED !== 'true' ||
        (process.env.AI_CLASSIFICATION_ACCEPTING !== undefined && process.env.AI_CLASSIFICATION_ACCEPTING !== 'true') || process.env.LEDGER_MUTATIONS_ENABLED !== '1') {
        throw new ServiceUnavailableException('自动分类暂不可用');
      }
      const active = await tx.aiClassificationJob.findFirst({ where: { userId, state: activeClassification } });
      if (active) throw new AiDecision(
        { code: 'REQUEST_IN_PROGRESS', message: '请等待当前分类完成', details: { operationId: active.operationKey } }, 409);
      const now = await this.clock(tx);
      await this.conversations.recoverExpired(tx, userId);
      const question = await tx.aiQuestionOperation.findFirst({ where: { conversation: { userId }, state: { in: ['preparing', 'sending'] } } });
      if (question || await this.usage.hasLiveCall(tx, userId)) throw classificationConflict('REQUEST_IN_PROGRESS', '请等待当前 AI 操作完成');
      const targets = await tx.ledgerEntry.findMany({ where: { userId, categoryId: null, occurredOn: { gte: day(input.startOn), lte: day(input.endOn) } },
        orderBy: [{ occurredOn: 'asc' }, { id: 'asc' }], select: { id: true, version: true, direction: true } });
      const directions = [...new Set(targets.map(target => target.direction))];
      if (targets.length && (!this.credentials.enabled() || !(await this.credentials.candidates(tx)).length || !projectDailyBudget() || !projectCostRates())) {
        throw new ServiceUnavailableException('自动分类模型暂不可用');
      }
      for (const direction of directions) {
        const fallback = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM categories WHERE user_id = ${userId} AND direction = ${direction} AND name = '其他' FOR SHARE`;
        if (fallback.length !== 1) throw classificationConflict('CATEGORY_FALLBACK_REQUIRED', '请先补齐相应方向的其他分类');
      }
      const batchId = id();
      const expiresAt = new Date(now.getTime() + 120000);
      if (targets.length) {
        const reservation = await this.points.reserveClassification(tx, userId, batchId, expiresAt);
        if (reservation === 'insufficient') throw classificationConflict('POINTS_INSUFFICIENT', '可用积分不足50分');
        if (typeof reservation === 'string' || !reservation.created || reservation.state !== 'pending') throw new ServiceUnavailableException();
      }
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { securityVersion: true } });
      const tail = await tx.aiClassificationJob.aggregate({ where: { userId }, _max: { sequence: true } });
      const sequence = (tail._max.sequence ?? 0n) + 1n;
      if (sequence > 9223372036854775807n) throw new ServiceUnavailableException();
      const job = await tx.aiClassificationJob.create({ data: { id: id(), userId, operationKey, fingerprint, sequence,
        startOn: day(input.startOn), endOn: day(input.endOn), noticeVersion: input.consent.noticeVersion,
        consentRevision: await this.authorization.consentRevisionForUser(tx, userId), securityVersion: user.securityVersion,
        state: targets.length ? 'queued' : 'completed', reason: targets.length ? null : 'no_entries',
        totalCount: targets.length, createdAt: now, updatedAt: now, completedAt: targets.length ? null : now } });
      for (let offset = 0; offset < targets.length; offset += 500) {
        await tx.aiClassificationTarget.createMany({ data: targets.slice(offset, offset + 500).map((target, index) => ({
          jobId: job.id, entryId: target.id, position: offset + index + 1, entryVersion: target.version, direction: target.direction,
        })) });
      }
      if (targets.length) await tx.aiClassificationBatch.create({ data: { id: batchId, jobId: job.id, number: 1,
        state: 'preparing', expiresAt, createdAt: now } });
      return this.view(tx, job);
    });
  }

  get(identity: Identity, key: string) {
    return this.authorization.write(identity, async tx => this.view(tx, await this.owned(tx, identity.userId, key)));
  }

  latest(identity: Identity) {
    return this.authorization.write(identity, async tx => {
      const job = await tx.aiClassificationJob.findFirst({ where: { userId: identity.userId }, orderBy: { sequence: 'desc' } });
      return job ? this.view(tx, job) : null;
    });
  }

  cancel(identity: Identity, key: string) {
    return this.authorization.write(identity, async tx => {
      const job = await this.owned(tx, identity.userId, key);
      return this.view(tx, terminal(job) ? job : await this.stop(tx, job, 'cancelled', 'user_cancelled', await this.clock(tx)));
    });
  }

  /** Internal worker entry. The caller must hold this job's user lock. */
  async stop(tx: Tx, job: AiClassificationJob, state: string, reason: string, now: Date) {
    const batches = await tx.aiClassificationBatch.findMany({ where: { jobId: job.id, state: { in: ['preparing', 'sending', 'ready'] } }, orderBy: { number: 'asc' } });
    for (const batch of batches) {
      await this.points.releaseQuestion(tx, job.userId, batch.id);
      await tx.aiClassificationBatch.update({ where: { id: batch.id }, data: { state: 'failed' } });
    }
    return tx.aiClassificationJob.update({ where: { id: job.id }, data: { state, reason, completedAt: now, updatedAt: now } });
  }

  /** Checks durable range consent, never fabricates a foreground/login session. Caller holds the user lock. */
  async failureReason(tx: Tx, job: AiClassificationJob): Promise<string | undefined> {
    const user = await tx.user.findUnique({ where: { id: job.userId }, select: { enabled: true, securityVersion: true } });
    if (!user?.enabled || user.securityVersion !== job.securityVersion) return 'account_changed';
    if (await this.authorization.consentRevisionForUser(tx, job.userId) !== job.consentRevision) return 'authorization_revoked';
    if (process.env.LEDGER_MUTATIONS_ENABLED !== '1' || process.env.AI_CLASSIFICATION_ENABLED !== 'true') return 'service_paused';
    return undefined;
  }

  /** Database recovery has no model dependency and runs even when new admission is disabled. */
  async recover() {
    // A failed first page must not permanently starve later accounts. Restart begins a new bounded pass.
    if (!this.recoveryCutoff) this.recoveryCutoff = await this.clock(this.prisma);
    const candidates = await this.prisma.aiClassificationJob.findMany({ where: { state: activeClassification, createdAt: { lte: this.recoveryCutoff },
      ...(this.recoveryCursor ? { id: { gt: this.recoveryCursor } } : {}) }, orderBy: { id: 'asc' }, take: 50 });
    this.recoveryCursor = candidates.at(-1)?.id;
    if (!candidates.length) this.recoveryCutoff = undefined;
    for (const candidate of candidates) {
      try {
        await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${candidate.userId} FOR UPDATE`;
          const job = await tx.aiClassificationJob.findUnique({ where: { id: candidate.id } });
          if (!job || terminal(job)) return;
          const now = await this.clock(tx);
          const batch = await tx.aiClassificationBatch.findFirst({ where: { jobId: job.id, state: { in: ['preparing', 'sending', 'ready'] } }, orderBy: { number: 'asc' } });
          let reason = await this.failureReason(tx, job);
          if (!reason && (!batch || batch.expiresAt <= now)) reason = batch && ['sending', 'ready'].includes(batch.state) ? 'outcome_unknown' : 'deadline';
          if (!reason && batch) {
            const reservation = await tx.pointReservation.findUnique({ where: { userId_operationId: { userId: job.userId, operationId: batch.id } } });
            if (!reservation || reservation.state !== 'pending' || reservation.expiresAt <= now) reason = 'deadline';
          }
          if (reason) await this.stop(tx, job, ['deadline', 'outcome_unknown'].includes(reason) ? 'failed' : 'stopped', reason, now);
        }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
      } catch { this.logger.warn('AI_CLASSIFICATION_RECOVERY_UNCONFIRMED'); }
    }
  }
}
