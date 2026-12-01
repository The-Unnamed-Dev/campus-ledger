export type BackupJobState = 'pending' | 'running' | 'succeeded' | 'failed' | 'expired';

export interface BackupPermissions {
  backupRead: boolean;
  backupTrigger: boolean;
  accountExport: boolean;
}

export interface BackupCapabilities {
  permissions: BackupPermissions;
  backupWorkerAvailable: boolean;
  accountExportAvailable: boolean;
}

export interface BackupJob {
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
}

export interface BackupJobsPage {
  items: BackupJob[];
  nextBefore: string | null;
}

export interface AccountExportJob {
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

export interface AccountExportJobsPage {
  items: AccountExportJob[];
  nextBefore: string | null;
}

export interface BackupExportAudit {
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

export interface BackupExportAuditPage {
  items: BackupExportAudit[];
  nextBefore: string | null;
}

export interface TriggerBackupRequest {
  purpose: string;
}

export interface CreateAccountExportRequest {
  targetUserId: string;
  purpose: string;
  startOn: string;
  endOn: string;
}

export type PendingBackupExportAction =
  | { kind: 'backup'; body: TriggerBackupRequest }
  | { kind: 'account_export'; body: CreateAccountExportRequest };

export interface PendingBackupExportOp {
  key: string;
  action: PendingBackupExportAction;
  inFlight: boolean;
}

export const backupStateLabels: Record<BackupJobState, string> = {
  pending: '待处理',
  running: '处理中',
  succeeded: '已完成',
  failed: '已失败',
  expired: '已过期',
};

export const backupReasonLabels: Record<string, string> = {
  lock_busy: '维护锁正在被其他备份或迁移任务占用，请稍后重试。',
  worker_timeout: '受限备份执行超时，请核对任务记录后再决定是否重发。',
  worker_unavailable: '受限备份 worker 暂不可用。',
  manifest_invalid: '备份清单或摘要校验失败，产物未通过完整性验证。',
  backup_failed: '受控备份执行失败，请查阅服务端脱敏诊断日志。',
  record_limit_exceeded: '该时间窗口内记录数超过 10,000 条上限，请缩小日期范围。',
  permission_revoked: '操作权限已被收回。',
  expired: '产物已超过 24 小时保存期限并自动清除。',
  artifact_corrupted: '产物缺失或校验和不一致，已拒绝下载。',
};

export const auditScopeLabels: Record<string, string> = {
  backup: '运维备份',
  account_export: '账户导出',
  permission: '权限变更',
};
