import { HttpException, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { requireAdmin } from '../auth/admin-role.js';
import { sha256 } from '../auth/auth-config.js';
import { AuthProblem, unavailable } from '../auth/auth-error.js';
import { AuthStore, type AuthTransaction } from '../auth/auth-store.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import type { AccountExportJob, BackupExportAudit, BackupJob } from '../generated/prisma/client.js';
import { parseBusinessDate } from '../ledger/business-date.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { decodeMasterKey, requestFingerprint, sealAccountExport, sha256Hex } from './backup-export-crypto.js';
import {
  ArtifactIntegrityError,
  backupPublicationIsAbsent,
  deleteExportArtifactFiles,
  deleteStaleExportTempFiles,
  openVerifiedBackupBundleStream,
  openVerifiedExportCiphertextStream,
  readBackupJobResult,
  verifyBackupBundleIntegrity,
  writePublishedExportFiles,
} from './backup-export-storage.js';
import { DownloadAuditJournal, type DownloadAudit } from './download-audit-journal.js';
import {
  BACKUP_EXPORT_CLOCK,
  BACKUP_RUNNING_LEASE_MS,
  BACKUP_WORKER_CLIENT,
  EXPORT_MAX_DAYS,
  EXPORT_MAX_RECORDS,
  EXPORT_RETENTION_MS,
  EXPORT_RUNNING_LEASE_MS,
  type AccountExportJobView,
  type BackupCapabilitiesView,
  type BackupExportAuditView,
  type BackupJobState,
  type BackupJobView,
  type BackupPermissionKey,
  type BackupPermissions,
  type BackupWorkerClient,
  type CreateAccountExportDto,
  type TriggerBackupDto,
} from './backup-export.types.js';

const PAGE_SIZE = 30;
const AUDIT_PAGE_SIZE = 50;
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HEX32 = /^[a-f0-9]{32}$/;
const HEX64 = /^[a-f0-9]{64}$/;

const newId = (): string => randomBytes(16).toString('hex');

function formatUtcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function parseDayCountInclusive(startOn: string, endOn: string): number {
  const start = Date.parse(`${startOn}T00:00:00Z`);
  const end = Date.parse(`${endOn}T00:00:00Z`);
  return Math.floor((end - start) / DAY_MS) + 1;
}

function isBackupExpired(job: BackupJob, now: Date): boolean {
  return job.state === 'succeeded' && Boolean(job.expiresAt && job.expiresAt <= now);
}

function toBackupJobView(row: BackupJob, now: Date): BackupJobView {
  const expired = isBackupExpired(row, now);
  return {
    id: row.id,
    actorId: row.actorId,
    purpose: row.purpose,
    state: expired ? 'expired' : row.state as BackupJobState,
    environment: row.environment,
    recoveryPoint: row.recoveryPoint,
    manifestDigest: row.manifestDigest,
    artifactDigest: row.artifactDigest,
    artifactBytes: row.artifactBytes === null ? null : row.artifactBytes.toString(),
    reason: expired ? 'expired' : row.reason,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

function toAccountExportView(row: AccountExportJob, now: Date): AccountExportJobView {
  const expired = row.state === 'succeeded' && row.expiresAt !== null && row.expiresAt <= now;
  return {
    id: row.id,
    actorId: row.actorId,
    targetUserId: row.targetUserId,
    purpose: row.purpose,
    startOn: formatUtcDate(row.startOn),
    endOn: formatUtcDate(row.endOn),
    state: expired ? 'expired' : (row.state as BackupJobState),
    recordCount: row.recordCount,
    artifactDigest: row.artifactDigest,
    artifactBytes: row.artifactBytes === null ? null : row.artifactBytes.toString(),
    reason: expired ? 'expired' : row.reason,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

function toAuditView(row: BackupExportAudit): BackupExportAuditView {
  return {
    id: row.id,
    actorId: row.actorId,
    operator: row.operator,
    targetUserId: row.targetUserId,
    jobId: row.jobId,
    scope: row.scope,
    action: row.action,
    purpose: row.purpose,
    outcome: row.outcome,
    reason: row.reason,
    artifactDigest: row.artifactDigest,
    createdAt: row.createdAt.toISOString(),
  };
}

function limitExceeded(message: string): HttpException {
  return new HttpException({ code: ErrorCode.EXPORT_LIMIT_EXCEEDED, message }, 422);
}

export interface BinaryStreamArtifact {
  filename: string;
  contentType: string;
  bytes: number;
  stream: Readable;
}

@Injectable()
export class BackupExportService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BackupExportService.name);
  private cleanupTimer: NodeJS.Timeout | undefined;
  private maintenanceRunning = false;
  private readonly downloadAudits: DownloadAuditJournal;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly store: AuthStore,
    private readonly sessions: SessionService,
    @Inject(BACKUP_WORKER_CLIENT) private readonly worker: BackupWorkerClient,
    @Inject(BACKUP_EXPORT_CLOCK) private readonly clock: () => Date,
  ) {
    const directory = config.backupExport?.auditDir ?? config.backupExport?.exportDir;
    this.downloadAudits = new DownloadAuditJournal(directory && join(directory, 'download-audit'), store, clock);
  }

  onModuleInit(): void {
    const settings = this.config.backupExport;
    if (!settings?.exportDir && !settings?.publishDir && !settings?.auditDir) return;
    void this.runMaintenance();
    this.cleanupTimer = setInterval(() => void this.runMaintenance(), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  private async runMaintenance(): Promise<void> {
    if (this.maintenanceRunning) return;
    this.maintenanceRunning = true;
    try {
      const settings = this.config.backupExport;
      const tasks = [
        ['ACCOUNT_EXPORT_CLEANUP_FAILED', settings?.exportDir && this.cleanupExpiredExports()],
        ['BACKUP_RECONCILE_FAILED', settings?.publishDir && this.reconcileRunningBackupJobs()],
        ['BACKUP_EXPIRY_AUDIT_FAILED', settings?.publishDir && this.reconcileExpiredBackups()],
        ['BACKUP_DOWNLOAD_AUDIT_FAILED', this.downloadAudits.reconcile()],
      ] as const;
      await Promise.all(tasks.map(async ([label, task]) => {
        try {
          await task;
        } catch {
          this.logger.warn(label);
        }
      }));
    } finally {
      this.maintenanceRunning = false;
    }
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private backupWorkerAvailable(): boolean {
    const settings = this.config.backupExport;
    return Boolean(settings?.workerUrl && settings?.publishDir && settings?.workerToken);
  }

  private accountExportAvailable(): boolean {
    const settings = this.config.backupExport;
    return Boolean(settings?.exportDir && settings?.exportEncryptionKey);
  }

  private async readPermissions(tx: AuthTransaction, userId: string): Promise<BackupPermissions> {
    const row = await tx.adminBackupPermission.findUnique({ where: { userId } });
    return {
      backupRead: row?.backupRead ?? false,
      backupTrigger: row?.backupTrigger ?? false,
      accountExport: row?.accountExport ?? false,
    };
  }

  private async authorizeAdmin(
    tx: AuthTransaction,
    actor: Identity,
    mode: 'read' | 'write',
    required?: BackupPermissionKey,
  ): Promise<BackupPermissions> {
    if (mode === 'read') {
      await this.sessions.authorizeRead(tx, actor);
    } else {
      await this.sessions.authorizeWrite(tx, actor);
    }
    await requireAdmin(tx, actor.userId);
    const perms = await this.readPermissions(tx, actor.userId);
    if (required) {
      const allowed =
        (required === 'backup_read' && perms.backupRead) ||
        (required === 'backup_trigger' && perms.backupTrigger) ||
        (required === 'account_export' && perms.accountExport);
      if (!allowed) throw new AuthProblem('NOT_FOUND');
    }
    return perms;
  }

  private async recordAudit(
    tx: AuthTransaction,
    entry: {
      actorId: string | null;
      operator: string;
      targetUserId?: string | null;
      jobId?: string | null;
      scope: 'backup' | 'account_export' | 'permission';
      action: string;
      purpose?: string | null;
      outcome: string;
      reason?: string | null;
      artifactDigest?: string | null;
      createdAt: Date;
    },
  ): Promise<void> {
    await tx.backupExportAudit.create({
      data: {
        id: newId(),
        actorId: entry.actorId,
        operator: entry.operator,
        targetUserId: entry.targetUserId ?? null,
        jobId: entry.jobId ?? null,
        scope: entry.scope,
        action: entry.action,
        purpose: entry.purpose ?? null,
        outcome: entry.outcome,
        reason: entry.reason ?? null,
        artifactDigest: entry.artifactDigest ?? null,
        createdAt: entry.createdAt,
      },
    });
  }

  /**
   * 核对停留在 pending/running 的备份任务：异步 worker 在应用停写重启后可能已写出结果清单，
   * 仅当清单与加密归档校验完整时转入 succeeded，超时无结果则收口为 failed。
   */
  async reconcileRunningBackupJobs(): Promise<void> {
    const publishDir = this.config.backupExport?.publishDir;
    const now = this.clock();
    const pendingJobs = await this.prisma.backupJob.findMany({
      where: { state: { in: ['pending', 'running'] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 20,
    });
    for (const job of pendingJobs) {
      if (publishDir) {
        const result = await readBackupJobResult(publishDir, job.id);
        if (result) {
          if (
            result.ok &&
            result.environment &&
            result.recoveryPoint &&
            result.artifactId &&
            result.manifestDigest &&
            result.artifactDigest &&
            result.artifactBytes &&
            HEX32.test(result.artifactId) &&
            HEX64.test(result.manifestDigest) &&
            HEX64.test(result.artifactDigest) &&
            (result.expiresAt === undefined || Number.isFinite(Date.parse(result.expiresAt)))
          ) {
            try {
              await verifyBackupBundleIntegrity(publishDir, {
                jobId: job.id,
                artifactId: result.artifactId,
                recoveryPoint: result.recoveryPoint,
                environment: result.environment,
                manifestDigest: result.manifestDigest,
                artifactDigest: result.artifactDigest,
              });
              await this.store.transaction(async (tx) => {
                const updated = await tx.backupJob.updateMany({
                  where: { id: job.id, state: { in: ['pending', 'running'] } },
                  data: {
                    state: 'succeeded',
                    environment: result.environment,
                    recoveryPoint: result.recoveryPoint,
                    artifactId: result.artifactId,
                    manifestDigest: result.manifestDigest,
                    artifactDigest: result.artifactDigest,
                    artifactBytes: BigInt(result.artifactBytes!),
                    finishedAt: now,
                    expiresAt: result.expiresAt === undefined ? null : new Date(result.expiresAt),
                  },
                });
                if (updated.count === 1) {
                  await this.recordAudit(tx, {
                    actorId: job.actorId,
                    operator: `admin:${job.actorId}`,
                    jobId: job.id,
                    scope: 'backup',
                    action: 'backup_trigger',
                    purpose: job.purpose,
                    outcome: 'succeeded',
                    artifactDigest: result.artifactDigest,
                    createdAt: now,
                  });
                }
              });
              continue;
            } catch (error) {
              const reason = error instanceof ArtifactIntegrityError ? error.reason : 'manifest_invalid';
              await this.reconcileBackupFailure(job, reason, now);
              continue;
            }
          }
          await this.reconcileBackupFailure(job, result.reason ?? 'backup_failed', now);
          continue;
        }
      }

      if (now.getTime() - job.createdAt.getTime() >= BACKUP_RUNNING_LEASE_MS) {
        await this.reconcileBackupFailure(job, 'worker_timeout', now);
      }
    }
  }

  private async reconcileBackupFailure(job: BackupJob, reason: string, now: Date): Promise<void> {
    await this.store.transaction(async (tx) => {
      const updated = await tx.backupJob.updateMany({
        where: { id: job.id, state: { in: ['pending', 'running'] } },
        data: { state: 'failed', reason, finishedAt: now },
      });
      if (updated.count === 1) {
        await this.recordAudit(tx, {
          actorId: job.actorId,
          operator: `admin:${job.actorId}`,
          jobId: job.id,
          scope: 'backup',
          action: 'backup_trigger',
          purpose: job.purpose,
          outcome: 'failed',
          reason,
          createdAt: now,
        });
      }
    });
  }

  async reconcileExpiredBackups(): Promise<void> {
    const publishDir = this.config.backupExport?.publishDir;
    if (!publishDir) return;
    const now = this.clock();
    // Paginate past partially removed bundles so one retained file cannot block later audits.
    let after: string | undefined;
    for (;;) {
      const jobs: BackupJob[] = await this.prisma.backupJob.findMany({
        where: { state: 'succeeded', expiresAt: { lte: now }, ...(after && { id: { gt: after } }) },
        orderBy: [{ id: 'asc' }],
        take: PAGE_SIZE,
      });
      for (const job of jobs) {
        if (job.artifactId && await backupPublicationIsAbsent(publishDir, job.id, job.artifactId)) {
          await this.store.transaction(async (tx) => {
            const result = await tx.backupJob.updateMany({
              where: { id: job.id, state: 'succeeded', expiresAt: { lte: now } },
              data: { state: 'expired', reason: 'expired' },
            });
            if (result.count === 1) {
              await this.recordAudit(tx, {
                actorId: job.actorId,
                operator: 'worker:backup-cleanup',
                jobId: job.id,
                scope: 'backup',
                action: 'backup_expire_cleanup',
                purpose: job.purpose,
                outcome: 'succeeded',
                artifactDigest: job.artifactDigest,
                createdAt: now,
              });
            }
          });
        }
      }
      if (jobs.length < PAGE_SIZE) return;
      after = jobs.at(-1)!.id;
    }
  }

  async capabilities(actor: Identity): Promise<BackupCapabilitiesView> {
    return this.store.transaction(async (tx) => {
      const permissions = await this.authorizeAdmin(tx, actor, 'read');
      return {
        permissions,
        backupWorkerAvailable: this.backupWorkerAvailable(),
        accountExportAvailable: this.accountExportAvailable(),
      };
    });
  }

  async listBackups(actor: Identity, before?: string) {
    await this.store.transaction((tx) => this.authorizeAdmin(tx, actor, 'read', 'backup_read'));
    await this.reconcileRunningBackupJobs();
    return this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'backup_read');
      const cursor = before ? await tx.backupJob.findUnique({ where: { id: before }, select: { id: true, createdAt: true } }) : null;
      if (before && !cursor) throw new AuthProblem('NOT_FOUND');
      const rows = await tx.backupJob.findMany({
        where: cursor
          ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
          : undefined,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE_SIZE + 1,
      });
      const now = this.clock();
      const items = rows.slice(0, PAGE_SIZE).map((row) => toBackupJobView(row, now));
      return { items, nextBefore: rows.length > PAGE_SIZE ? items.at(-1)!.id : null };
    });
  }

  async getBackup(actor: Identity, id: string): Promise<BackupJobView> {
    await this.store.transaction((tx) => this.authorizeAdmin(tx, actor, 'read', 'backup_read'));
    await this.reconcileRunningBackupJobs();
    return this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'backup_read');
      const row = await tx.backupJob.findUnique({ where: { id } });
      if (!row) throw new AuthProblem('NOT_FOUND');
      return toBackupJobView(row, this.clock());
    });
  }

  async triggerBackup(actor: Identity, key: string, dto: TriggerBackupDto): Promise<{ job: BackupJobView; replayed: boolean }> {
    const purpose = dto.purpose.trim();
    if (purpose === '') throw new AuthProblem('VALIDATION_ERROR');
    await this.store.transaction((tx) => this.authorizeAdmin(tx, actor, 'write', 'backup_trigger'));
    await this.reconcileRunningBackupJobs();
    const keyHash = sha256(key);
    const digest = requestFingerprint(key, ['backup_trigger', purpose]);

    const prepared = await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'write', 'backup_trigger');
      const existing = await tx.backupJob.findUnique({
        where: { actorId_keyHash: { actorId: actor.userId, keyHash } },
      });
      if (existing) {
        if (existing.requestDigest !== digest) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
        return { replayed: true as const, job: existing };
      }
      if (!this.backupWorkerAvailable()) {
        throw unavailable();
      }
      const now = this.clock();
      const job = await tx.backupJob.create({
        data: {
          id: newId(),
          actorId: actor.userId,
          keyHash,
          requestDigest: digest,
          purpose,
          state: 'running',
          createdAt: now,
          startedAt: now,
        },
      });
      await this.recordAudit(tx, {
        actorId: actor.userId,
        operator: `admin:${actor.userId}`,
        jobId: job.id,
        scope: 'backup',
        action: 'backup_trigger',
        purpose,
        outcome: 'started',
        createdAt: now,
      });
      return { replayed: false as const, job };
    });

    if (prepared.replayed) {
      return { job: toBackupJobView(prepared.job, this.clock()), replayed: true };
    }

    const result = await this.worker.triggerBackup(prepared.job.id);
    if (result.ok && result.accepted === true) {
      return { job: toBackupJobView(prepared.job, this.clock()), replayed: false };
    }

    const finishAt = this.clock();
    if (!result.ok) {
      if (!result.outcomeUnknown) {
        await this.markBackupFailed(actor.userId, prepared.job.id, purpose, result.reason, finishAt);
      }
      throw new ServiceUnavailableException();
    }

    const publishDir = this.config.backupExport?.publishDir;
    if (!publishDir) {
      await this.markBackupFailed(actor.userId, prepared.job.id, purpose, 'worker_unavailable', finishAt);
      throw new ServiceUnavailableException();
    }

    try {
      await verifyBackupBundleIntegrity(publishDir, {
        jobId: prepared.job.id,
        artifactId: result.artifactId,
        recoveryPoint: result.recoveryPoint,
        environment: result.environment,
        manifestDigest: result.manifestDigest,
        artifactDigest: result.artifactDigest,
      });
    } catch (error) {
      const reason = error instanceof ArtifactIntegrityError ? error.reason : 'manifest_invalid';
      await this.markBackupFailed(actor.userId, prepared.job.id, purpose, reason, finishAt);
      throw new ServiceUnavailableException();
    }

    const completed = await this.store.transaction(async (tx) => {
      const updated = await tx.backupJob.updateMany({
        where: { id: prepared.job.id, state: { in: ['pending', 'running'] } },
        data: {
          state: 'succeeded',
          environment: result.environment,
          recoveryPoint: result.recoveryPoint,
          artifactId: result.artifactId,
          manifestDigest: result.manifestDigest,
          artifactDigest: result.artifactDigest,
          artifactBytes: result.artifactBytes,
          finishedAt: finishAt,
          expiresAt: result.expiresAt === undefined ? null : new Date(result.expiresAt),
        },
      });
      if (updated.count === 1) {
        await this.recordAudit(tx, {
          actorId: actor.userId,
          operator: `admin:${actor.userId}`,
          jobId: prepared.job.id,
          scope: 'backup',
          action: 'backup_trigger',
          purpose,
          outcome: 'succeeded',
          artifactDigest: result.artifactDigest,
          createdAt: finishAt,
        });
      }
      const authoritative = await tx.backupJob.findUnique({ where: { id: prepared.job.id } });
      return authoritative ?? prepared.job;
    });

    return { job: toBackupJobView(completed, finishAt), replayed: false };
  }

  private async markBackupFailed(
    actorId: string,
    jobId: string,
    purpose: string,
    reason: string,
    finishedAt: Date,
  ): Promise<void> {
    await this.store.transaction(async (tx) => {
      const updated = await tx.backupJob.updateMany({
        where: { id: jobId, state: { in: ['pending', 'running'] } },
        data: { state: 'failed', reason, finishedAt },
      });
      if (updated.count === 1) {
        await this.recordAudit(tx, {
          actorId,
          operator: `admin:${actorId}`,
          jobId,
          scope: 'backup',
          action: 'backup_trigger',
          purpose,
          outcome: 'failed',
          reason,
          createdAt: finishedAt,
        });
      }
    });
  }

  async downloadBackupArtifact(
    actor: Identity,
    id: string,
    deliver: (artifact: BinaryStreamArtifact) => Promise<boolean>,
  ): Promise<void> {
    await this.store.transaction((tx) => this.authorizeAdmin(tx, actor, 'read', 'backup_read'));
    await this.reconcileRunningBackupJobs();
    const job = await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'backup_read');
      const row = await tx.backupJob.findUnique({ where: { id } });
      if (!row) throw new AuthProblem('NOT_FOUND');
      return row;
    });

    const publishDir = this.config.backupExport?.publishDir;
    if (!publishDir) throw new ServiceUnavailableException();
    if (
      job.state !== 'succeeded' ||
      isBackupExpired(job, this.clock()) ||
      !job.artifactId ||
      !job.recoveryPoint ||
      !job.environment ||
      !job.manifestDigest ||
      !job.artifactDigest
    ) {
      throw new AuthProblem('NOT_FOUND');
    }

    const startAt = this.clock();
    await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'backup_read');
      await this.recordAudit(tx, {
        actorId: actor.userId,
        operator: `admin:${actor.userId}`,
        jobId: job.id,
        scope: 'backup',
        action: 'backup_download',
        purpose: job.purpose,
        outcome: 'started',
        artifactDigest: job.artifactDigest,
        createdAt: startAt,
      });
    });

    let streamArtifact: { stream: Readable; bytes: number };
    try {
      streamArtifact = await openVerifiedBackupBundleStream(publishDir, {
        jobId: job.id,
        artifactId: job.artifactId,
        recoveryPoint: job.recoveryPoint,
        environment: job.environment,
        manifestDigest: job.manifestDigest,
        artifactDigest: job.artifactDigest,
      });
    } catch (error) {
      const reason = error instanceof ArtifactIntegrityError ? error.reason : 'artifact_corrupted';
      await this.store.transaction(async (tx) => {
        await this.recordAudit(tx, {
          actorId: actor.userId,
          operator: `admin:${actor.userId}`,
          jobId: job.id,
          scope: 'backup',
          action: 'backup_download',
          purpose: job.purpose,
          outcome: 'failed',
          reason,
          artifactDigest: job.artifactDigest,
          createdAt: this.clock(),
        });
      });
      throw new ServiceUnavailableException();
    }

    try {
      await this.store.transaction(async (tx) => {
        await this.authorizeAdmin(tx, actor, 'read', 'backup_read');
      });
      if (isBackupExpired(job, this.clock())) throw new AuthProblem('NOT_FOUND');
    } catch (error) {
      streamArtifact.stream.destroy();
      await this.store.transaction(async (tx) => {
        await this.recordAudit(tx, {
          actorId: actor.userId,
          operator: `admin:${actor.userId}`,
          jobId: job.id,
          scope: 'backup',
          action: 'backup_download',
          purpose: job.purpose,
          outcome: 'failed',
          reason: isBackupExpired(job, this.clock()) ? 'expired' : 'permission_revoked',
          artifactDigest: job.artifactDigest,
          createdAt: this.clock(),
        });
      }).catch(() => undefined);
      throw error;
    }

    await this.deliverWithAudit({
      filename: `${job.id}.tar`,
      contentType: 'application/x-tar',
      bytes: streamArtifact.bytes,
      stream: streamArtifact.stream,
    }, deliver, {
      actorId: actor.userId,
      operator: `admin:${actor.userId}`,
      jobId: job.id,
      scope: 'backup',
      action: 'backup_download',
      purpose: job.purpose,
      artifactDigest: job.artifactDigest,
    });
  }

  private async deliverWithAudit(
    artifact: BinaryStreamArtifact,
    deliver: (artifact: BinaryStreamArtifact) => Promise<boolean>,
    entry: DownloadAudit,
  ): Promise<void> {
    let auditId: string;
    try {
      auditId = await this.downloadAudits.begin(entry);
    } catch {
      artifact.stream.destroy();
      await this.store.transaction((tx) => this.recordAudit(tx, {
        ...entry, outcome: 'failed', reason: 'audit_unavailable', createdAt: this.clock(),
      }));
      throw new ServiceUnavailableException();
    }
    let delivered = false;
    try {
      delivered = await deliver(artifact);
    } finally {
      await this.downloadAudits.finish(auditId, entry, delivered);
    }
  }

  async listAccountExports(actor: Identity, before?: string) {
    const now = this.clock();
    return this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'account_export');
      const cursor = before
        ? await tx.accountExportJob.findFirst({
            where: { id: before, actorId: actor.userId },
            select: { id: true, createdAt: true },
          })
        : null;
      if (before && !cursor) throw new AuthProblem('NOT_FOUND');
      const rows = await tx.accountExportJob.findMany({
        where: {
          actorId: actor.userId,
          ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE_SIZE + 1,
      });
      const items = rows.slice(0, PAGE_SIZE).map((row) => toAccountExportView(row, now));
      return { items, nextBefore: rows.length > PAGE_SIZE ? items.at(-1)!.id : null };
    });
  }

  async getAccountExport(actor: Identity, id: string): Promise<AccountExportJobView> {
    const now = this.clock();
    return this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'account_export');
      const row = await tx.accountExportJob.findFirst({ where: { id, actorId: actor.userId } });
      if (!row) throw new AuthProblem('NOT_FOUND');
      return toAccountExportView(row, now);
    });
  }

  async createAccountExport(
    actor: Identity,
    key: string,
    dto: CreateAccountExportDto,
  ): Promise<{ job: AccountExportJobView; replayed: boolean }> {
    const purpose = dto.purpose.trim();
    if (purpose === '') throw new AuthProblem('VALIDATION_ERROR');
    let startOn: string;
    let endOn: string;
    try {
      startOn = parseBusinessDate(dto.startOn);
      endOn = parseBusinessDate(dto.endOn);
    } catch {
      throw new AuthProblem('VALIDATION_ERROR');
    }
    if (endOn < startOn) {
      throw new AuthProblem('VALIDATION_ERROR');
    }
    if (parseDayCountInclusive(startOn, endOn) > EXPORT_MAX_DAYS) {
      throw limitExceeded(`账户导出时间范围最多 ${EXPORT_MAX_DAYS} 天，请缩小日期范围`);
    }

    const now = this.clock();
    const keyHash = sha256(key);
    const digest = requestFingerprint(key, ['account_export', dto.targetUserId, purpose, startOn, endOn]);

    const prepared = await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'write', 'account_export');
      const existing = await tx.accountExportJob.findUnique({
        where: { actorId_keyHash: { actorId: actor.userId, keyHash } },
      });
      if (existing) {
        if (existing.requestDigest !== digest) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
        return { replayed: true as const, job: existing };
      }
      if (!this.accountExportAvailable()) {
        throw unavailable();
      }
      // 锁操作者行以串行化同一管理员的并发账户导出检查。
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${actor.userId} FOR UPDATE`;
      const active = await tx.accountExportJob.findFirst({
        where: { actorId: actor.userId, state: { in: ['pending', 'running'] } },
      });
      if (active) {
        if (now.getTime() - active.createdAt.getTime() >= EXPORT_RUNNING_LEASE_MS) {
          const reclaimed = await tx.accountExportJob.updateMany({
            where: { id: active.id, state: { in: ['pending', 'running'] } },
            data: { state: 'failed', reason: 'worker_timeout', finishedAt: now },
          });
          if (reclaimed.count === 1) {
            await this.recordAudit(tx, {
              actorId: actor.userId,
              operator: `admin:${actor.userId}`,
              targetUserId: active.targetUserId,
              jobId: active.id,
              scope: 'account_export',
              action: 'export_create',
              purpose: active.purpose,
              outcome: 'failed',
              reason: 'worker_timeout',
              createdAt: now,
            });
          }
        } else {
          throw new AuthProblem('REQUEST_IN_PROGRESS');
        }
      }

      const target = await tx.user.findUnique({ where: { id: dto.targetUserId }, select: { id: true } });
      if (!target) throw new AuthProblem('NOT_FOUND');

      const job = await tx.accountExportJob.create({
        data: {
          id: newId(),
          actorId: actor.userId,
          targetUserId: dto.targetUserId,
          keyHash,
          requestDigest: digest,
          purpose,
          startOn: new Date(`${startOn}T00:00:00Z`),
          endOn: new Date(`${endOn}T00:00:00Z`),
          state: 'running',
          createdAt: now,
        },
      });
      await this.recordAudit(tx, {
        actorId: actor.userId,
        operator: `admin:${actor.userId}`,
        targetUserId: dto.targetUserId,
        jobId: job.id,
        scope: 'account_export',
        action: 'export_create',
        purpose,
        outcome: 'started',
        createdAt: now,
      });
      return { replayed: false as const, job };
    });

    if (prepared.replayed) {
      return { job: toAccountExportView(prepared.job, now), replayed: true };
    }

    const settings = this.config.backupExport;
    if (!settings?.exportDir || !settings.exportEncryptionKey) {
      await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'export_unavailable');
      throw new ServiceUnavailableException();
    }

    let snapshotRows: Array<{
      occurredOn: Date;
      direction: string;
      amountMinor: bigint;
      category: { name: string } | null;
    }>;
    let generatedAt: string;
    try {
      const snapshot = await this.prisma.$transaction(
        async (tx) => {
          // 仅读快照校验会话与权限，不持 FOR UPDATE 阻塞该管理员并发读取或登出。
          await this.authorizeAdmin(tx, actor, 'read', 'account_export');
          const rows = await tx.ledgerEntry.findMany({
            where: {
              userId: dto.targetUserId,
              occurredOn: {
                gte: new Date(`${startOn}T00:00:00Z`),
                lte: new Date(`${endOn}T00:00:00Z`),
              },
            },
            select: {
              occurredOn: true,
              direction: true,
              amountMinor: true,
              category: { select: { name: true } },
            },
            orderBy: [{ occurredOn: 'asc' }, { id: 'asc' }],
            take: EXPORT_MAX_RECORDS + 1,
          });
          return { rows, generatedAt: this.clock().toISOString() };
        },
        { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 },
      );
      snapshotRows = snapshot.rows;
      generatedAt = snapshot.generatedAt;
    } catch (error) {
      if (error instanceof AuthProblem) {
        await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'permission_revoked');
        throw error;
      }
      await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'snapshot_failed');
      throw new ServiceUnavailableException();
    }

    if (snapshotRows.length > EXPORT_MAX_RECORDS) {
      await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'record_limit_exceeded');
      throw limitExceeded(`单次账户导出最多 ${EXPORT_MAX_RECORDS} 条记录，请缩小日期范围`);
    }

    const payload = {
      schemaVersion: 1,
      exportId: prepared.job.id,
      targetUserId: dto.targetUserId,
      startOn,
      endOn,
      currency: 'CNY',
      generatedAt,
      recordCount: snapshotRows.length,
      records: snapshotRows.map((row) => ({
        occurredOn: formatUtcDate(row.occurredOn),
        direction: row.direction,
        categoryName: row.category?.name ?? null,
        amount: formatMinorAmount(row.amountMinor),
      })),
    };

    const finishAt = this.clock();
    const expiresAt = new Date(finishAt.getTime() + EXPORT_RETENTION_MS);

    let ciphertext: Buffer;
    let artifactDigest: string;
    try {
      const masterKey = decodeMasterKey(settings.exportEncryptionKey);
      const aad = `campus-ledger:account-export:v1:${prepared.job.id}:${actor.userId}:${dto.targetUserId}`;
      ciphertext = sealAccountExport(Buffer.from(JSON.stringify(payload), 'utf8'), masterKey, aad);
      artifactDigest = sha256Hex(ciphertext);
      await writePublishedExportFiles(
        settings.exportDir,
        {
          format: 1,
          kind: 'account_export',
          id: prepared.job.id,
          actorId: actor.userId,
          targetUserId: dto.targetUserId,
          sha256: artifactDigest,
          bytes: String(ciphertext.length),
          recordCount: snapshotRows.length,
          expiresAt: expiresAt.toISOString(),
        },
        ciphertext,
      );
    } catch {
      await deleteExportArtifactFiles(settings.exportDir, prepared.job.id).catch(() => undefined);
      await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'storage_failed');
      throw new ServiceUnavailableException();
    }

    try {
      const completed = await this.store.transaction(async (tx) => {
        await this.authorizeAdmin(tx, actor, 'write', 'account_export');
        const updated = await tx.accountExportJob.updateMany({
          where: { id: prepared.job.id, state: { in: ['pending', 'running'] } },
          data: {
            state: 'succeeded',
            recordCount: snapshotRows.length,
            artifactDigest,
            artifactBytes: BigInt(ciphertext.length),
            finishedAt: finishAt,
            expiresAt,
          },
        });
        if (updated.count === 1) {
          await this.recordAudit(tx, {
            actorId: actor.userId,
            operator: `admin:${actor.userId}`,
            targetUserId: dto.targetUserId,
            jobId: prepared.job.id,
            scope: 'account_export',
            action: 'export_create',
            purpose,
            outcome: 'succeeded',
            artifactDigest,
            createdAt: finishAt,
          });
        }
        const authoritative = await tx.accountExportJob.findUnique({ where: { id: prepared.job.id } });
        return { transitioned: updated.count === 1, row: authoritative ?? prepared.job };
      });
      if (!completed.transitioned) {
        await deleteExportArtifactFiles(settings.exportDir, prepared.job.id).catch(() => undefined);
      }
      return { job: toAccountExportView(completed.row, finishAt), replayed: false };
    } catch (error) {
      if (error instanceof AuthProblem) {
        if (await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'permission_revoked')) {
          await deleteExportArtifactFiles(settings.exportDir, prepared.job.id).catch(() => undefined);
        }
        throw error;
      }
      // A lost commit acknowledgement can leave a succeeded row. Only delete after a
      // separate committed transaction confirms this request transitioned it to failed.
      if (await this.failAccountExport(actor.userId, dto.targetUserId, prepared.job.id, purpose, 'commit_failed')) {
        await deleteExportArtifactFiles(settings.exportDir, prepared.job.id).catch(() => undefined);
      }
      throw new ServiceUnavailableException();
    }
  }

  private async failAccountExport(
    actorId: string,
    targetUserId: string,
    jobId: string,
    purpose: string,
    reason: string,
  ): Promise<boolean> {
    const now = this.clock();
    return this.store.transaction(async (tx) => {
      const updated = await tx.accountExportJob.updateMany({
        where: { id: jobId, state: { in: ['pending', 'running'] } },
        data: { state: 'failed', reason, finishedAt: now },
      });
      if (updated.count === 1) {
        await this.recordAudit(tx, {
          actorId,
          operator: `admin:${actorId}`,
          targetUserId,
          jobId,
          scope: 'account_export',
          action: 'export_create',
          purpose,
          outcome: 'failed',
          reason,
          createdAt: now,
        });
      }
      return updated.count === 1;
    });
  }

  async downloadAccountExport(
    actor: Identity,
    id: string,
    deliver: (artifact: BinaryStreamArtifact) => Promise<boolean>,
  ): Promise<void> {
    const now = this.clock();
    const job = await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'account_export');
      const row = await tx.accountExportJob.findFirst({ where: { id, actorId: actor.userId } });
      if (!row) throw new AuthProblem('NOT_FOUND');
      return row;
    });

    const exportDir = this.config.backupExport?.exportDir;
    if (!exportDir) throw new ServiceUnavailableException();

    if (job.state === 'succeeded' && job.expiresAt !== null && job.expiresAt <= now) {
      await this.expireAndDeleteSingleExport(exportDir, job, actor.userId, now);
      throw new AuthProblem('NOT_FOUND');
    }

    if (job.state !== 'succeeded' || !job.artifactDigest) {
      throw new AuthProblem('NOT_FOUND');
    }

    await this.store.transaction(async (tx) => {
      await this.authorizeAdmin(tx, actor, 'read', 'account_export');
      await this.recordAudit(tx, {
        actorId: actor.userId,
        operator: `admin:${actor.userId}`,
        targetUserId: job.targetUserId,
        jobId: job.id,
        scope: 'account_export',
        action: 'export_download',
        purpose: job.purpose,
        outcome: 'started',
        artifactDigest: job.artifactDigest,
        createdAt: this.clock(),
      });
    });

    let streamArtifact: { stream: Readable; bytes: number };
    try {
      streamArtifact = await openVerifiedExportCiphertextStream(exportDir, {
        id: job.id,
        actorId: job.actorId,
        targetUserId: job.targetUserId,
        artifactDigest: job.artifactDigest,
        now: this.clock(),
      });
    } catch (error) {
      const reason = error instanceof ArtifactIntegrityError ? error.reason : 'artifact_corrupted';
      if (reason === 'export_expired') {
        await this.expireAndDeleteSingleExport(exportDir, job, actor.userId, this.clock());
        throw new AuthProblem('NOT_FOUND');
      }
      await this.store.transaction(async (tx) => {
        await this.recordAudit(tx, {
          actorId: actor.userId,
          operator: `admin:${actor.userId}`,
          targetUserId: job.targetUserId,
          jobId: job.id,
          scope: 'account_export',
          action: 'export_download',
          purpose: job.purpose,
          outcome: 'failed',
          reason,
          artifactDigest: job.artifactDigest,
          createdAt: this.clock(),
        });
      });
      throw new ServiceUnavailableException();
    }

    try {
      await this.store.transaction(async (tx) => {
        await this.authorizeAdmin(tx, actor, 'read', 'account_export');
      });
    } catch (error) {
      streamArtifact.stream.destroy();
      await this.store.transaction(async (tx) => {
        await this.recordAudit(tx, {
          actorId: actor.userId,
          operator: `admin:${actor.userId}`,
          targetUserId: job.targetUserId,
          jobId: job.id,
          scope: 'account_export',
          action: 'export_download',
          purpose: job.purpose,
          outcome: 'failed',
          reason: 'permission_revoked',
          artifactDigest: job.artifactDigest,
          createdAt: this.clock(),
        });
      }).catch(() => undefined);
      throw error;
    }

    await this.deliverWithAudit({
      filename: `${job.id}.enc`,
      contentType: 'application/octet-stream',
      bytes: streamArtifact.bytes,
      stream: streamArtifact.stream,
    }, deliver, {
      actorId: actor.userId,
      operator: `admin:${actor.userId}`,
      targetUserId: job.targetUserId,
      jobId: job.id,
      scope: 'account_export',
      action: 'export_download',
      purpose: job.purpose,
      artifactDigest: job.artifactDigest,
    });
  }

  private async expireAndDeleteSingleExport(
    exportDir: string,
    job: AccountExportJob,
    actorId: string,
    now: Date,
  ): Promise<void> {
    let deleted = false;
    try {
      await deleteExportArtifactFiles(exportDir, job.id);
      deleted = true;
    } catch {
      deleted = false;
    }
    await this.store.transaction(async (tx) => {
      if (deleted) {
        const result = await tx.accountExportJob.updateMany({
          where: { id: job.id, cleanedAt: null },
          data: { state: 'expired', reason: 'expired', cleanedAt: now },
        });
        if (result.count === 1) {
          await this.recordAudit(tx, {
            actorId,
            operator: `admin:${actorId}`,
            targetUserId: job.targetUserId,
            jobId: job.id,
            scope: 'account_export',
            action: 'export_expire_cleanup',
            purpose: job.purpose,
            outcome: 'succeeded',
            artifactDigest: job.artifactDigest,
            createdAt: now,
          });
        }
      } else {
        await tx.accountExportJob.updateMany({
          where: { id: job.id, state: 'succeeded' },
          data: { state: 'expired', reason: 'expired' },
        });
      }
      await this.recordAudit(tx, {
        actorId,
        operator: `admin:${actorId}`,
        targetUserId: job.targetUserId,
        jobId: job.id,
        scope: 'account_export',
        action: 'export_download',
        purpose: job.purpose,
        outcome: 'failed',
        reason: deleted ? 'expired' : 'cleanup_failed',
        artifactDigest: job.artifactDigest,
        createdAt: now,
      });
    });
  }

  async cleanupExpiredExports(): Promise<number> {
    const exportDir = this.config.backupExport?.exportDir;
    const now = this.clock();
    const staleDeadline = new Date(now.getTime() - EXPORT_RUNNING_LEASE_MS);
    const staleRunning = await this.prisma.accountExportJob.findMany({
      where: { state: { in: ['pending', 'running'] }, createdAt: { lte: staleDeadline } },
      take: 50,
    });
    for (const stale of staleRunning) {
      await this.store.transaction(async (tx) => {
        const updated = await tx.accountExportJob.updateMany({
          where: { id: stale.id, state: { in: ['pending', 'running'] } },
          data: { state: 'failed', reason: 'worker_timeout', finishedAt: now },
        });
        if (updated.count === 1) {
          await this.recordAudit(tx, {
            actorId: stale.actorId,
            operator: 'worker:export-cleanup',
            targetUserId: stale.targetUserId,
            jobId: stale.id,
            scope: 'account_export',
            action: 'export_create',
            purpose: stale.purpose,
            outcome: 'failed',
            reason: 'worker_timeout',
            createdAt: now,
          });
        }
      });
    }

    if (!exportDir) return 0;
    await deleteStaleExportTempFiles(exportDir, new Date(now.getTime() - EXPORT_RETENTION_MS));
    const expiredJobs = await this.prisma.accountExportJob.findMany({
      where: {
        OR: [
          { state: 'succeeded', expiresAt: { lte: now } },
          { state: 'expired', cleanedAt: null },
          { state: 'failed', cleanedAt: null, createdAt: { lte: staleDeadline } },
        ],
      },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: 50,
    });
    let cleaned = 0;
    for (const job of expiredJobs) {
      let deleted = true;
      try {
        await deleteExportArtifactFiles(exportDir, job.id);
      } catch {
        deleted = false;
      }
      if (!deleted) {
        await this.store.transaction(async (tx) => {
          await tx.accountExportJob.updateMany({
            where: { id: job.id, state: 'succeeded' },
            data: { state: 'expired', reason: 'expired' },
          });
          await this.recordAudit(tx, {
            actorId: job.actorId,
            operator: 'worker:export-cleanup',
            targetUserId: job.targetUserId,
            jobId: job.id,
            scope: 'account_export',
            action: 'export_expire_cleanup',
            purpose: job.purpose,
            outcome: 'failed',
            reason: 'cleanup_failed',
            artifactDigest: job.artifactDigest,
            createdAt: now,
          });
        });
        continue;
      }
      await this.store.transaction(async (tx) => {
        const result = await tx.accountExportJob.updateMany({
          where: { id: job.id, state: job.state, cleanedAt: null },
          data: job.state === 'failed' ? { cleanedAt: now } : { state: 'expired', reason: 'expired', cleanedAt: now },
        });
        if (result.count === 1) {
          await this.recordAudit(tx, {
            actorId: job.actorId,
            operator: 'worker:export-cleanup',
            targetUserId: job.targetUserId,
            jobId: job.id,
            scope: 'account_export',
            action: 'export_expire_cleanup',
            purpose: job.purpose,
            outcome: 'succeeded',
            artifactDigest: job.artifactDigest,
            createdAt: now,
          });
          cleaned++;
        }
      });
    }
    return cleaned;
  }

  async listAudit(actor: Identity, before?: string) {
    return this.store.transaction(async (tx) => {
      const perms = await this.authorizeAdmin(tx, actor, 'read');
      if (!perms.backupRead && !perms.backupTrigger && !perms.accountExport) {
        throw new AuthProblem('NOT_FOUND');
      }
      const scopes = [];
      if (perms.backupRead) {
        scopes.push({ scope: 'backup' });
      } else if (perms.backupTrigger) {
        scopes.push({ scope: 'backup', actorId: actor.userId });
      }
      if (perms.accountExport) {
        scopes.push({ scope: 'account_export', actorId: actor.userId });
      }
      if (perms.backupRead) {
        scopes.push({ scope: 'permission' });
      } else {
        scopes.push({ scope: 'permission', targetUserId: actor.userId });
      }
      const whereScope = { OR: scopes };
      const cursor = before
        ? await tx.backupExportAudit.findFirst({ where: { id: before, ...whereScope }, select: { id: true, createdAt: true } })
        : null;
      if (before && !cursor) throw new AuthProblem('NOT_FOUND');
      const rows = await tx.backupExportAudit.findMany({
        where: cursor
          ? {
              AND: [
                whereScope,
                { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] },
              ],
            }
          : whereScope,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: AUDIT_PAGE_SIZE + 1,
      });
      const items = rows.slice(0, AUDIT_PAGE_SIZE).map(toAuditView);
      return { items, nextBefore: rows.length > AUDIT_PAGE_SIZE ? items.at(-1)!.id : null };
    });
  }
}
