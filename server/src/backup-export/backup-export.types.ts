import { IsISO8601, IsOptional, Matches } from 'class-validator';

export type BackupPermissionKey = 'backup_read' | 'backup_trigger' | 'account_export';

export type BackupJobState = 'pending' | 'running' | 'succeeded' | 'failed' | 'expired';

export interface BackupPermissions {
  backupRead: boolean;
  backupTrigger: boolean;
  accountExport: boolean;
}

export interface BackupCapabilitiesView {
  permissions: BackupPermissions;
  backupWorkerAvailable: boolean;
  accountExportAvailable: boolean;
}

export interface BackupJobView {
  id: string;
  actorId: string;
  purpose: string;
  state: BackupJobState;
  environment: string | null;
  recoveryPoint: string | null;
  manifestDigest: string | null;
  artifactDigest: string | null;
  artifactBytes: string | null;
  reason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
}

export interface AccountExportJobView {
  id: string;
  actorId: string;
  targetUserId: string;
  purpose: string;
  startOn: string;
  endOn: string;
  state: BackupJobState;
  recordCount: number | null;
  artifactDigest: string | null;
  artifactBytes: string | null;
  reason: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

export interface BackupExportAuditView {
  id: string;
  actorId: string | null;
  operator: string;
  targetUserId: string | null;
  jobId: string | null;
  scope: string;
  action: string;
  purpose: string | null;
  outcome: string;
  reason: string | null;
  artifactDigest: string | null;
  createdAt: string;
}

export class JobIdParam {
  @Matches(/^[a-f0-9]{32}$/)
  id!: string;
}

export class BeforeCursorQuery {
  @IsOptional()
  @Matches(/^[a-f0-9]{32}$/)
  before?: string;
}

export class TriggerBackupDto {
  /** 申请用途（1-120 个可打印字符，不含控制字符）。 */
  @Matches(/^[^\p{Cc}\p{Cs}]{1,120}$/u)
  purpose!: string;
}

export class CreateAccountExportDto {
  @Matches(/^[a-f0-9]{32}$/)
  targetUserId!: string;

  @Matches(/^[^\p{Cc}\p{Cs}]{1,120}$/u)
  purpose!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  startOn!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  endOn!: string;
}

export type BackupWorkerResult =
  | {
      ok: true;
      accepted?: false;
      environment: string;
      recoveryPoint: string;
      artifactId: string;
      manifestDigest: string;
      artifactDigest: string;
      artifactBytes: bigint;
      expiresAt?: string;
    }
  | {
      ok: true;
      accepted: true;
    }
  | {
      ok: false;
      reason: 'lock_busy' | 'worker_timeout' | 'worker_unavailable' | 'manifest_invalid' | 'backup_failed';
      outcomeUnknown?: true;
    };

export interface BackupWorkerClient {
  triggerBackup(jobId: string): Promise<BackupWorkerResult>;
}

export const BACKUP_WORKER_CLIENT = Symbol('BACKUP_WORKER_CLIENT');
export const BACKUP_EXPORT_CLOCK = Symbol('BACKUP_EXPORT_CLOCK');
export const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const EXPORT_MAX_DAYS = 366;
export const EXPORT_MAX_RECORDS = 10_000;
export const BACKUP_RUNNING_LEASE_MS = 15 * 60 * 1000;
export const EXPORT_RUNNING_LEASE_MS = 5 * 60 * 1000;
