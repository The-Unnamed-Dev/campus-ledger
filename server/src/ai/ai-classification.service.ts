import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { sha256 } from '../auth/auth-config.js';
import type { EngagementClock } from '../engagement/activity.js';
import { PointsService } from '../engagement/points.service.js';
import type { AiClassificationBatch, AiClassificationJob, Category, LedgerDirection, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_CLASSIFICATION_CLOCK, activeClassification } from './ai-classification-input.js';
import { ClassificationFailure, parseClassification, prepareClassification,
  type ClassificationChoice, type PreparedClassification } from './ai-classification-model.js';
import { AiClassificationStore } from './ai-classification.store.js';
import { AiModelClient, type AiModelOutcome } from './ai-model-client.js';
import { AiModelCredentials, type AiModelCredential } from './ai-model-credentials.js';
import { AiModelUsageStore } from './ai-model-usage.store.js';

type Tx = Prisma.TransactionClient;
const id = () => randomBytes(16).toString('hex');
const active = (job: AiClassificationJob) => ['queued', 'running'].includes(job.state);
const stamp = (category: Category) => sha256(JSON.stringify([category.name, category.direction, category.updatedAt.toISOString()]));
interface FrozenDecision {
  version: 1;
  entries: Array<{ id: string; version: number; direction: LedgerDirection }>;
  categories: Array<{ id: string; direction: LedgerDirection; stamp: string }>;
  skips: string[];
  choices: ClassificationChoice[];
}
interface Dispatch {
  job: AiClassificationJob; batch: AiClassificationBatch; credential: AiModelCredential;
  prepared: PreparedClassification; skips: string[]; categories: FrozenDecision['categories'];
  readonly redactionIds: readonly string[];
}

@Injectable()
export class AiClassificationService {
  private readonly logger = new Logger(AiClassificationService.name);
  private readonly running = new Map<string, Promise<void>>();
  private readonly cancellations = new Set<AbortController>();
  private cursor?: string;
  private cutoff?: Date;
  private stopped = false;
  constructor(private readonly prisma: PrismaService, private readonly store: AiClassificationStore,
    private readonly points: PointsService, private readonly usage: AiModelUsageStore,
    private readonly credentials: AiModelCredentials, private readonly client: AiModelClient,
    @Inject(AI_CLASSIFICATION_CLOCK) private readonly clock: EngagementClock) {}

  private transaction<T>(userId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      return work(tx);
    }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
  }

  /** Bounded scan independent of clients. Network waits run outside the scanner and database transactions. */
  async sweep() {
    if (this.stopped) return;
    // Scanner width follows the live pool. Admission still re-reads under the environment lock.
    // Keep local decision recovery moving even if the pool cannot currently be read/decrypted.
    let concurrency = 1;
    try { concurrency = Math.max(1, (await this.credentials.candidates()).length); } catch { /* New sends fail closed in prepare. */ }
    if (this.running.size >= concurrency) return;
    if (!this.cutoff) this.cutoff = await this.clock(this.prisma);
    const jobs = await this.prisma.aiClassificationJob.findMany({ where: { state: activeClassification,
      createdAt: { lte: this.cutoff }, ...(this.cursor ? { id: { gt: this.cursor } } : {}) }, orderBy: { id: 'asc' }, take: 50 });
    if (!jobs.length) { this.cursor = undefined; this.cutoff = undefined; return; }
    for (const job of jobs) {
      if (this.stopped || this.running.size >= concurrency) break;
      this.cursor = job.id;
      if (this.running.has(job.id)) continue;
      const task = this.runJob(job.id).catch(() => { this.logger.warn('AI_CLASSIFICATION_BATCH_UNCONFIRMED'); })
        .finally(() => { this.running.delete(job.id); });
      this.running.set(job.id, task);
    }
  }

  async shutdown() {
    this.stopped = true;
    for (const cancellation of this.cancellations) cancellation.abort();
    await Promise.allSettled(this.running.values());
  }

  /** One durable batch at a time; also used by isolated fault-injection tests. */
  async runJob(jobId: string) {
    const candidate = await this.prisma.aiClassificationJob.findUnique({ where: { id: jobId } });
    if (!candidate || !active(candidate)) return;
    // An unconfirmed claim may already be committed. Never hand it to the transport on a thrown acknowledgement.
    const dispatch = await this.transaction(candidate.userId, tx => this.prepare(tx, candidate));
    if (!dispatch) return;
    await this.send(dispatch);
  }

  private async eligible(tx: Tx, job: AiClassificationJob, batch: AiClassificationBatch, now: Date) {
    const reason = await this.store.failureReason(tx, job) ??
      (batch.expiresAt <= now || !await this.points.hasClassificationReservation(tx, job.userId, batch.id)
        ? (batch.state === 'preparing' ? 'deadline' : 'outcome_unknown') : undefined);
    if (!reason) return true;
    await this.store.stop(tx, job, ['deadline', 'outcome_unknown'].includes(reason) ? 'failed' : 'stopped', reason, now);
    return false;
  }

  private async prepare(tx: Tx, original: AiClassificationJob): Promise<Dispatch | undefined> {
    const job = await tx.aiClassificationJob.findUniqueOrThrow({ where: { id: original.id } });
    if (!active(job)) return;
    const now = await this.clock(tx);
    const batch = await tx.aiClassificationBatch.findFirst({ where: { jobId: job.id, state: { in: ['preparing', 'sending', 'ready'] } }, orderBy: { number: 'asc' } });
    if (!batch) throw new ServiceUnavailableException();
    if (!await this.eligible(tx, job, batch, now)) return;
    if (batch.state === 'ready') { await this.commit(tx, job, batch); return; }
    if (batch.state !== 'preparing' || (batch.leaseUntil && batch.leaseUntil > now)) return;
    if (!this.credentials.enabled()) { await this.store.stop(tx, job, 'stopped', 'service_paused', now); return; }
    const targets = await tx.aiClassificationTarget.findMany({ where: { jobId: job.id, state: 'pending' }, orderBy: { position: 'asc' }, take: 10 });
    if (!targets.length) throw new ServiceUnavailableException();
    const rows = await tx.ledgerEntry.findMany({ where: { userId: job.userId, id: { in: targets.map(row => row.entryId) }, categoryId: null,
      occurredOn: { gte: job.startOn, lte: job.endOn } }, select: { id: true, version: true, direction: true, merchant: true, note: true } });
    const entries = targets.flatMap(target => {
      const row = rows.find(value => value.id === target.entryId && value.version === target.entryVersion && value.direction === target.direction);
      return row ? [row] : [];
    });
    const skips = targets.filter(target => !entries.some(row => row.id === target.entryId)).map(target => target.entryId);
    if (!entries.length) {
      await tx.aiClassificationTarget.updateMany({ where: { jobId: job.id, entryId: { in: skips }, state: 'pending' }, data: { batchId: batch.id, state: 'skipped' } });
      await this.points.releaseQuestion(tx, job.userId, batch.id);
      await this.complete(tx, job, batch, 0, skips.length, '0', { quoted: '0', charged: '0', covered: '0', audits: [] }, now);
      return;
    }
    const candidates = await tx.category.findMany({ where: { userId: job.userId, direction: { in: [...new Set(entries.map(row => row.direction))] } }, orderBy: { id: 'asc' } });
    // Preserve the complete read boundary even when serialization shrinks or handoff drops targets/directions.
    const redactionIds = [job.userId, job.id, job.operationKey, batch.id, ...targets.map(row => row.entryId), ...candidates.map(row => row.id)];
    let prepared: PreparedClassification;
    try { prepared = prepareClassification(entries, candidates, redactionIds); }
    catch (error) {
      if (!(error instanceof ClassificationFailure)) throw error;
      await this.store.stop(tx, job, 'stopped', error.message, now); return;
    }
    const expiresAt = new Date(Math.min(batch.expiresAt.getTime(), now.getTime() + 90000));
    const ownerToken = id();
    const owned = await tx.aiClassificationBatch.update({ where: { id: batch.id }, data: {
      ownerToken, generation: { increment: 1 }, leaseUntil: new Date(now.getTime() + 15000), expiresAt } });
    const admission = await this.usage.claimClassification(tx, { id: batch.id, expiresAt }, job.userId,
      await this.credentials.candidates(tx), Buffer.byteLength(prepared.body));
    if ('reason' in admission) {
      const reason = admission.reason === 'points_insufficient' ? 'points_exhausted' : admission.reason === 'unavailable' ? 'service_paused' : admission.reason;
      await this.store.stop(tx, job, reason === 'deadline' ? 'failed' : 'stopped', reason, now); return;
    }
    const selected = [...skips, ...prepared.entries.map(row => row.id)];
    await tx.aiClassificationTarget.updateMany({ where: { jobId: job.id, entryId: { in: selected }, state: 'pending' }, data: { state: 'claimed', batchId: batch.id } });
    const sending = await tx.aiClassificationBatch.update({ where: { id: owned.id }, data: { state: 'sending' } });
    await tx.aiClassificationJob.update({ where: { id: job.id }, data: { state: 'running', updatedAt: now } });
    return { job, batch: sending, credential: admission.credential, prepared, skips, redactionIds,
      categories: candidates.filter(row => prepared.categories.some(value => value.id === row.id)).map(row => ({ id: row.id, direction: row.direction, stamp: stamp(row) })) };
  }

  private async current(tx: Tx, dispatch: Dispatch) {
    const job = await tx.aiClassificationJob.findUniqueOrThrow({ where: { id: dispatch.job.id } });
    const batch = await tx.aiClassificationBatch.findUniqueOrThrow({ where: { id: dispatch.batch.id } });
    if (!active(job) || batch.state !== 'sending' || batch.ownerToken !== dispatch.batch.ownerToken || batch.generation !== dispatch.batch.generation) return;
    if (!await this.eligible(tx, job, batch, await this.clock(tx))) return;
    return { job, batch };
  }

  /** Re-read immediately before transport under the same user lock as ledger/category mutations. */
  private async refreshForSend(tx: Tx, dispatch: Dispatch, job: AiClassificationJob, batch: AiClassificationBatch) {
    const rows = await tx.ledgerEntry.findMany({ where: { userId: job.userId,
      id: { in: dispatch.prepared.entries.map(row => row.id) }, categoryId: null,
      occurredOn: { gte: job.startOn, lte: job.endOn } },
    select: { id: true, version: true, direction: true, merchant: true, note: true } });
    const entries = dispatch.prepared.entries.flatMap(original => {
      const row = rows.find(row => row.id === original.id && row.version === original.version && row.direction === original.direction);
      return row ? [row] : [];
    });
    const skips = [...dispatch.skips, ...dispatch.prepared.entries.filter(original => !entries.some(row => row.id === original.id)).map(row => row.id)];
    if (!entries.length) {
      // Free the old slot and budget before the next batch can become visible to another worker.
      const released = await this.usage.markNotSent(tx, batch.id);
      if (released.count !== 1) throw new ServiceUnavailableException();
      await tx.aiClassificationTarget.updateMany({ where: { jobId: job.id, batchId: batch.id, state: 'claimed' }, data: { state: 'skipped' } });
      await this.points.releaseQuestion(tx, job.userId, batch.id);
      await this.complete(tx, job, batch, 0, skips.length, '0', { quoted: '0', charged: '0', covered: '0', audits: [] }, await this.clock(tx));
      return 'skipped';
    }
    const directions = [...new Set(entries.map(row => row.direction))];
    const candidates = await tx.category.findMany({ where: { userId: job.userId, direction: { in: directions } }, orderBy: { id: 'asc' } });
    const frozen = dispatch.categories.filter(row => directions.includes(row.direction));
    if (candidates.length !== frozen.length || candidates.some(row => !frozen.some(previous =>
      previous.id === row.id && previous.direction === row.direction && previous.stamp === stamp(row)))) {
      await this.store.stop(tx, job, 'stopped', 'category_unavailable', await this.clock(tx));
      return 'stopped';
    }
    const prepared = prepareClassification(entries, candidates, dispatch.redactionIds);
    if (prepared.entries.length !== entries.length) throw new ServiceUnavailableException();
    dispatch.prepared = prepared;
    dispatch.skips = skips;
    dispatch.categories = frozen;
    return 'ready';
  }

  private async send(dispatch: Dispatch) {
    const cancellation = new AbortController();
    this.cancellations.add(cancellation);
    let response: Promise<AiModelOutcome> | undefined;
    let handed = false;
    let verified = false;
    let checking = false;
    const watch = setInterval(() => {
      if (checking || cancellation.signal.aborted) return;
      checking = true;
      void this.transaction(dispatch.job.userId, tx => this.current(tx, dispatch)).then(current => {
        if (!current) cancellation.abort();
      }).catch(() => cancellation.abort()).finally(() => { checking = false; });
    }, 1000);
    watch.unref();
    try {
      try {
        const readiness = await this.transaction(dispatch.job.userId, async tx => {
          const batch = await tx.aiClassificationBatch.findUniqueOrThrow({ where: { id: dispatch.batch.id } });
          if (batch.ownerToken !== dispatch.batch.ownerToken || batch.generation !== dispatch.batch.generation) return;
          // Even a cancelled/expired job can prove this exact original holder never handed off.
          verified = true;
          const current = await this.current(tx, dispatch);
          if (!current) return;
          if (!this.credentials.enabled() || this.stopped) return;
          const refreshed = await this.refreshForSend(tx, dispatch, current.job, current.batch);
          if (refreshed !== 'ready') return refreshed;
          const now = await this.clock(tx);
          if (!await this.eligible(tx, current.job, current.batch, now)) return;
          const remaining = current.batch.expiresAt.getTime() - now.getTime();
          handed = true;
          response = this.client.start(dispatch.credential, dispatch.prepared.body, remaining, cancellation.signal).response;
          void response.catch(() => {});
        });
        if (readiness === 'skipped') return;
      } catch {
        // No resend after an ambiguous handoff transaction, even if transport had not visibly started.
        if (response) {
          const outcome = await response;
          await this.observe(dispatch.batch.id, outcome);
        } else await this.usage.observe(dispatch.batch.id, { dispatch: 'possible', terminal: false });
        await this.fail(dispatch, 'outcome_unknown'); return;
      }
      if (!response) {
        // A stale owner cannot clear another generation's sending/budget facts.
        if (verified && !handed) await this.usage.observe(dispatch.batch.id, { dispatch: 'not_sent' });
        await this.fail(dispatch, 'service_paused'); return;
      }
      const outcome = await response;
      await this.observe(dispatch.batch.id, outcome);
      if (outcome.kind !== 'answer') {
        if (outcome.kind === 'failure' && outcome.reason === 'credentials_rejected') this.credentials.rejected(dispatch.credential);
        await this.fail(dispatch, outcome.kind === 'failure' ? outcome.reason : 'invalid_output'); return;
      }
      let choices: ClassificationChoice[];
      try { choices = parseClassification(outcome.text, dispatch.prepared); }
      catch { await this.fail(dispatch, 'invalid_output'); return; }
      const decision: FrozenDecision = { version: 1, entries: dispatch.prepared.entries.map(row => ({ id: row.id, version: row.version, direction: row.direction })),
        categories: dispatch.categories, skips: dispatch.skips, choices };
      await this.transaction(dispatch.job.userId, async tx => {
        const current = await this.current(tx, dispatch);
        if (current) await tx.aiClassificationBatch.update({ where: { id: dispatch.batch.id }, data: {
          state: 'ready', decision: decision as unknown as Prisma.InputJsonObject } });
      });
      // A crash here is recoverable using only the durable validated decision, never another model request.
      await this.transaction(dispatch.job.userId, async tx => {
        const job = await tx.aiClassificationJob.findUniqueOrThrow({ where: { id: dispatch.job.id } });
        const batch = await tx.aiClassificationBatch.findUniqueOrThrow({ where: { id: dispatch.batch.id } });
        if (active(job) && batch.state === 'ready' && await this.eligible(tx, job, batch, await this.clock(tx))) await this.commit(tx, job, batch);
      });
    } finally { clearInterval(watch); cancellation.abort(); this.cancellations.delete(cancellation); }
  }

  private observe(batchId: string, outcome: AiModelOutcome) {
    const terminal = outcome.kind !== 'failure' || outcome.reason !== 'outcome_unknown';
    return this.usage.observe(batchId, { dispatch: terminal || (outcome.kind === 'failure' && outcome.responded) ? 'sent' : 'possible', terminal, usage: outcome.usage });
  }

  private fail(dispatch: Dispatch, reason: string) {
    return this.transaction(dispatch.job.userId, async tx => {
      const current = await this.current(tx, dispatch);
      if (!current) return;
      const stopped = ['input_too_large', 'service_paused'].includes(reason);
      await this.store.stop(tx, current.job, stopped ? 'stopped' : 'failed', reason === 'invalid_answer' ? 'invalid_output' : reason, await this.clock(tx));
    });
  }

  private async commit(tx: Tx, job: AiClassificationJob, batch: AiClassificationBatch) {
    const decision = batch.decision as unknown as FrozenDecision;
    // Trusted decisions are still checked against their durable target and call facts before any write.
    if (!decision || decision.version !== 1 || !Array.isArray(decision.entries) || !Array.isArray(decision.skips) ||
      !Array.isArray(decision.categories) || !Array.isArray(decision.choices) || decision.entries.length + decision.skips.length > 10 ||
      decision.choices.length !== decision.entries.length || !decision.entries.length) throw new ServiceUnavailableException();
    const targets = await tx.aiClassificationTarget.findMany({ where: { jobId: job.id, batchId: batch.id, state: 'claimed' } });
    const ids = [...decision.entries.map(row => row.id), ...decision.skips];
    if (new Set(ids).size !== ids.length || targets.length !== ids.length || targets.some(row => !ids.includes(row.entryId)) ||
      decision.entries.some(row => !targets.some(target => target.entryId === row.id && target.entryVersion === row.version && target.direction === row.direction)) ||
      new Set(decision.choices.map(row => row.entryId)).size !== decision.entries.length ||
      decision.choices.some(row => !decision.entries.some(entry => entry.id === row.entryId))) throw new ServiceUnavailableException();
    for (const frozen of [...decision.categories].sort((a, b) => a.id.localeCompare(b.id))) {
      await tx.$queryRaw`SELECT id FROM categories WHERE id = ${frozen.id} AND user_id = ${job.userId} FOR SHARE`;
      const category = await tx.category.findFirst({ where: { id: frozen.id, userId: job.userId } });
      if (!category || category.direction !== frozen.direction || stamp(category) !== frozen.stamp) {
        await this.store.stop(tx, job, 'stopped', 'category_unavailable', await this.clock(tx)); return;
      }
    }
    const quote = await this.usage.quote(tx, batch.id);
    if (!quote || quote.quotePoints === null) throw new ServiceUnavailableException();
    const now = await this.clock(tx);
    let succeeded = 0;
    const audits: Array<{ entryId: string; auditId: string }> = [];
    for (const entry of [...decision.entries].sort((a, b) => a.id.localeCompare(b.id))) {
      const choice = decision.choices.find(row => row.entryId === entry.id)!;
      if (!decision.categories.some(row => row.id === choice.categoryId && row.direction === entry.direction)) throw new ServiceUnavailableException();
      const changed = entry.version >= 2147483647 ? { count: 0 } : await tx.ledgerEntry.updateMany({ where: {
        id: entry.id, userId: job.userId, version: entry.version, categoryId: null, direction: entry.direction,
        occurredOn: { gte: job.startOn, lte: job.endOn },
      }, data: { categoryId: choice.categoryId, version: { increment: 1 }, updatedAt: now } });
      if (changed.count) {
        succeeded++;
        const auditId = id();
        await tx.ledgerAudit.create({ data: { id: auditId, userId: job.userId, entryId: entry.id,
          operation: 'edit', source: 'ai_classification', createdAt: now } });
        audits.push({ entryId: entry.id, auditId });
      }
      await tx.aiClassificationTarget.update({ where: { jobId_entryId: { jobId: job.id, entryId: entry.id } },
        data: { state: changed.count ? 'succeeded' : 'skipped' } });
    }
    await tx.aiClassificationTarget.updateMany({ where: { jobId: job.id, batchId: batch.id, entryId: { in: decision.skips } }, data: { state: 'skipped' } });
    const receipt = await this.points.settleClassification(tx, job.userId, batch.id, quote.quotePoints);
    if (!receipt) throw new ServiceUnavailableException();
    const { expiresAt, ...settlement } = receipt;
    await this.complete(tx, job, batch, succeeded, targets.length - succeeded, receipt.charged, { ...settlement, audits }, now);
    if (batch.expiresAt <= await this.clock(tx) || await this.points.questionDeadlineReached(tx, expiresAt)) throw new ServiceUnavailableException();
  }

  private async complete(tx: Tx, job: AiClassificationJob, batch: AiClassificationBatch, succeeded: number, skipped: number,
    charged: string, settlement: Prisma.InputJsonObject, now: Date) {
    await tx.aiClassificationBatch.update({ where: { id: batch.id }, data: { state: 'committed', settlement } });
    const progress = await tx.aiClassificationJob.update({ where: { id: job.id }, data: {
      processedCount: { increment: succeeded + skipped }, succeededCount: { increment: succeeded }, skippedCount: { increment: skipped },
      chargedPoints: { increment: BigInt(charged) }, updatedAt: now } });
    const remaining = await tx.aiClassificationTarget.count({ where: { jobId: job.id, state: 'pending' } });
    if (!remaining) {
      if (progress.processedCount !== progress.totalCount) throw new ServiceUnavailableException();
      await tx.aiClassificationJob.update({ where: { id: job.id }, data: { state: 'completed', reason: 'finished', completedAt: now } });
    } else {
      const nextId = id(), expiresAt = new Date(now.getTime() + 120000);
      const reservation = await this.points.reserveNextClassification(tx, job.userId, nextId, expiresAt);
      if (typeof reservation === 'string') {
        await this.store.stop(tx, progress, reservation === 'insufficient' ? 'stopped' : 'failed',
          reservation === 'insufficient' ? 'points_exhausted' : 'deadline', now);
      } else {
        if (!reservation.created || reservation.state !== 'pending') throw new ServiceUnavailableException();
        await tx.aiClassificationBatch.create({ data: { id: nextId, jobId: job.id, number: batch.number + 1, state: 'preparing', expiresAt, createdAt: now } });
      }
    }
    if (batch.expiresAt <= await this.clock(tx)) throw new ServiceUnavailableException();
  }
}
