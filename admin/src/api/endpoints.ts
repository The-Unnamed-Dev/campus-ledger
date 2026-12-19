/**
 * 管理端用到的后端接口。
 *
 * 分页契约见 docs/api/issue-183-admin-pagination.md。这里的类型是**契约的镜像**，
 * 字段名与可空性必须与服务端一致；服务端契约变更时同步改这里，不要就地加可选字段掩盖漂移。
 *
 * 刻意没有「按账号发布」的入口：管理端只发全员公告（ADR-03 §2.3）。
 * 后端仍支持定向公告（供 #105 的系统自动写入），但那不是管理端界面该调用的能力。
 */
import type { ListPage } from './page';
import { type ApiClient } from './client';
import type { AuditPage, UserChange, UsersPage } from './users';
import type { CredentialAudit, CredentialChange, CredentialPool, CredentialReceipt } from './credentials';
import type {
  AccountExportJob,
  AccountExportJobsPage,
  BackupCapabilities,
  BackupExportAuditPage,
  BackupJob,
  BackupJobsPage,
  CreateAccountExportRequest,
  TriggerBackupRequest,
} from './backupExport';

export interface LoginResult {
  token: string;
  expiresAt: string;
}

export interface Identity {
  userId: string;
  account: string;
  nickname: string | null;
}

/** 发布回执与发布记录项共用的审计字段。全员公告的目标字段为 null。 */
export interface AnnouncementReceipt {
  id: string;
  title: string;
  body: string;
  publishedAt: string;
  publisherId: string;
  targetId: string | null;
  targetAccount: string | null;
}

export type AnnouncementPage = ListPage<AnnouncementReceipt>;

/** 管理端提交的载荷：只有这三项，`account` 不在其中。 */
export interface AnnouncementDraft {
  title: string;
  body: string;
}

export interface Endpoints {
  login(account: string, password: string, idempotencyKey: string): Promise<LoginResult>;
  me(): Promise<Identity>;
  /**
   * 撤销会话。
   *
   * 必须传入要撤销的那个令牌：调用方在登出时已经把它从内存里清掉了，
   * 如果这里依赖实例令牌，请求会不带 Authorization，服务端返回 401，
   * 会话留在服务端直到自然过期。
   */
  logout(token: string): Promise<void>;
  publish(draft: AnnouncementDraft, idempotencyKey: string): Promise<AnnouncementReceipt>;
  history(page?: number): Promise<AnnouncementPage>;
  users(query: string, page?: number): Promise<UsersPage>;
  userAudit(id: string, page?: number): Promise<AuditPage>;
  changeUser(change: UserChange, idempotencyKey: string): Promise<unknown>;
  credentials(): Promise<CredentialPool>;
  credentialAudit(page?: number): Promise<CredentialAudit>;
  credentialOperation(key: string): Promise<CredentialReceipt | null>;
  changeCredential(change: CredentialChange, key: string): Promise<CredentialReceipt>;
  backupCapabilities(): Promise<BackupCapabilities>;
  backups(page?: number): Promise<BackupJobsPage>;
  triggerBackup(body: TriggerBackupRequest, key: string): Promise<BackupJob>;
  downloadBackup(id: string): Promise<{ blob: Blob; filename: string }>;
  accountExports(page?: number): Promise<AccountExportJobsPage>;
  createAccountExport(body: CreateAccountExportRequest, key: string): Promise<AccountExportJob>;
  downloadAccountExport(id: string): Promise<{ blob: Blob; filename: string }>;
  backupExportAudit(page?: number): Promise<BackupExportAuditPage>;
}

/**
 * 发布请求体。
 *
 * 单独导出并单独测试：issue 的验收要求是「请求体不含 account」，
 * 这条要求必须在可被断言的位置表达，而不是散落在组件里的对象字面量。
 */
export function publishBody(draft: AnnouncementDraft): { audience: 'all'; title: string; body: string } {
  return { audience: 'all', title: draft.title, body: draft.body };
}

export function createEndpoints(client: ApiClient): Endpoints {
  return {
    credentials: () => client.request<CredentialPool>('/admin/ai-credentials'),
    credentialAudit: (page = 1) => client.request<CredentialAudit>('/admin/ai-credentials/audit?page=' + page),
    credentialOperation: (key) => client.request<CredentialReceipt | null>('/admin/ai-credentials/operations/' + encodeURIComponent(key)),
    changeCredential: (change, key) => client.request<CredentialReceipt>('/admin/ai-credentials/operations', {
      method: 'POST', body: change, idempotencyKey: key, timeoutMs: 65_000,
    }),
    backupCapabilities: () => client.request<BackupCapabilities>('/admin/backup-export/capabilities'),
    backups: (page = 1) => client.request<BackupJobsPage>('/admin/backups?page=' + page),
    triggerBackup: (body, key) => client.request<BackupJob>('/admin/backups', {
      method: 'POST', body, idempotencyKey: key, timeoutMs: 65_000,
    }),
    downloadBackup: (id) => client.requestBlob('/admin/backups/' + encodeURIComponent(id) + '/artifact', { timeoutMs: 65_000 }),
    accountExports: (page = 1) => client.request<AccountExportJobsPage>('/admin/account-exports?page=' + page),
    createAccountExport: (body, key) => client.request<AccountExportJob>('/admin/account-exports', {
      method: 'POST', body, idempotencyKey: key, timeoutMs: 30_000,
    }),
    downloadAccountExport: (id) => client.requestBlob('/admin/account-exports/' + encodeURIComponent(id) + '/download', { timeoutMs: 30_000 }),
    backupExportAudit: (page = 1) => client.request<BackupExportAuditPage>('/admin/backup-export/audit?page=' + page),
    login: (account, password, idempotencyKey) =>
      client.request<LoginResult>('/auth/login', {
        method: 'POST',
        body: { account, password },
        idempotencyKey,
      }),
    me: () => client.request<Identity>('/auth/me'),
    logout: async (token) => {
      // 登出失败不影响本地状态：令牌已经从内存里丢掉，界面不必等它。
      // 但请求本身必须带令牌，否则服务端不会撤销会话。
      await client
        .request<unknown>('/auth/logout', { method: 'POST', token })
        .catch(() => undefined);
    },
    publish: (draft, idempotencyKey) =>
      client.request<AnnouncementReceipt>('/admin/announcements', {
        method: 'POST',
        body: publishBody(draft),
        idempotencyKey,
      }),
    users: (query, page = 1) => {
      const params = new URLSearchParams(query);
      params.set('page', String(page));
      return client.request<UsersPage>('/admin/users?' + params.toString());
    },
    userAudit: (id, page = 1) => client.request<AuditPage>('/admin/users/' + encodeURIComponent(id) + '/audit?page=' + page),
    changeUser: (change, idempotencyKey) => client.request('/admin/users/' + encodeURIComponent(change.id) + '/' + change.kind, {
      method: 'PATCH',
      body: change.body,
      idempotencyKey,
    }),
    history: (page = 1) => client.request<AnnouncementPage>('/admin/announcements?page=' + page),
  };
}
