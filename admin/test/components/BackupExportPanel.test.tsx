import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { createEndpoints } from '../../src/api/endpoints';
import type {
  AccountExportJob,
  AccountExportJobsPage,
  BackupCapabilities,
  BackupExportAuditPage,
  BackupJob,
  BackupJobsPage,
  CreateAccountExportRequest,
  PendingBackupExportOp,
  TriggerBackupRequest,
} from '../../src/api/backupExport';
import { BackupExportPanel } from '../../src/components/BackupExportPanel';
import type { AdminSession } from '../../src/session/useSession';

const ADMIN_ID = 'a'.repeat(32);
const TARGET_USER_ID = 'b'.repeat(32);
const JOB_ID = 'c'.repeat(32);
const EXPORT_ID = 'd'.repeat(32);

function makeBackupJob(overrides: Partial<BackupJob> = {}): BackupJob {
  return {
    id: JOB_ID,
    actorId: ADMIN_ID,
    purpose: '发版前备份',
    state: 'succeeded',
    environment: 'test',
    recoveryPoint: '20261201T000000Z-73dbd8a00000',
    manifestDigest: 'e'.repeat(64),
    artifactDigest: 'f'.repeat(64),
    artifactBytes: '4096',
    reason: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    startedAt: '2026-12-01T00:00:01.000Z',
    finishedAt: '2026-12-01T00:00:05.000Z',
    ...overrides,
  };
}

function makeExportJob(overrides: Partial<AccountExportJob> = {}): AccountExportJob {
  return {
    id: EXPORT_ID,
    actorId: ADMIN_ID,
    targetUserId: TARGET_USER_ID,
    purpose: '核对申诉',
    startOn: '2026-11-01',
    endOn: '2026-11-30',
    state: 'succeeded',
    recordCount: 12,
    artifactDigest: '1'.repeat(64),
    artifactBytes: '1024',
    reason: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:00:02.000Z',
    expiresAt: '2026-12-02T00:00:02.000Z',
    ...overrides,
  };
}

function setup(
  options: {
    capabilities?: BackupCapabilities;
    backups?: BackupJobsPage;
    exportsPage?: AccountExportJobsPage;
    audit?: BackupExportAuditPage;
    onListBackups?: (url: string) => Response;
    onListExports?: (url: string) => Response;
    onListAudit?: (url: string) => Response;
    onTriggerBackup?: (body: TriggerBackupRequest, key: string | null) => Response | Promise<Response>;
    onCreateExport?: (body: CreateAccountExportRequest, key: string | null) => Response | Promise<Response>;
    onDownload?: (url: string) => Response | Promise<Response>;
    status?: number;
  } = {},
  pending = new Map<string, PendingBackupExportOp>(),
) {
  const calls: Array<{ url: string; method: string; key: string | null; body?: unknown }> = [];
  const caps: BackupCapabilities = options.capabilities ?? {
    permissions: { backupRead: true, backupTrigger: true, accountExport: true },
    backupWorkerAvailable: true,
    accountExportAvailable: true,
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = new Headers(init?.headers).get('Idempotency-Key');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, key, body });

    if (options.status) {
      return Response.json(
        { error: { code: 'ADMIN_REQUIRED', message: '需要管理员权限' } },
        { status: options.status },
      );
    }
    if (url.endsWith('/admin/backup-export/capabilities')) {
      return Response.json({ data: caps });
    }
    if (url.includes('/admin/backups') && url.endsWith('/artifact')) {
      return (
        options.onDownload?.(url) ??
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            'Content-Type': 'application/x-tar',
            'Content-Disposition': `attachment; filename="${JOB_ID}.tar"`,
          },
        })
      );
    }
    if (url.includes('/admin/account-exports') && url.endsWith('/download')) {
      return (
        options.onDownload?.(url) ??
        new Response(new Uint8Array([4, 5, 6]), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${EXPORT_ID}.enc"`,
          },
        })
      );
    }
    if (url.endsWith('/admin/backups') && method === 'POST') {
      return (
        options.onTriggerBackup?.(body as TriggerBackupRequest, key) ??
        Response.json({ data: makeBackupJob() }, { status: 201 })
      );
    }
    if (url.includes('/admin/backups')) {
      return options.onListBackups?.(url) ?? Response.json({ data: options.backups ?? { items: [], page: 1, total: 0 } });
    }
    if (url.endsWith('/admin/account-exports') && method === 'POST') {
      return (
        options.onCreateExport?.(body as CreateAccountExportRequest, key) ??
        Response.json({ data: makeExportJob() }, { status: 201 })
      );
    }
    if (url.includes('/admin/account-exports')) {
      return options.onListExports?.(url) ?? Response.json({ data: options.exportsPage ?? { items: [], page: 1, total: 0 } });
    }
    if (url.includes('/admin/backup-export/audit')) {
      return options.onListAudit?.(url) ?? Response.json({ data: options.audit ?? { items: [], page: 1, total: 0 } });
    }
    throw new Error(`未预期请求: ${method} ${url}`);
  };

  const signOut = vi.fn();
  const saveBlob = vi.fn();
  const session: AdminSession = {
    id: 1,
    userId: ADMIN_ID,
    account: 'admin_root',
    nickname: null,
    initialHistory: { items: [], page: 1, total: 0 },
    endpoints: createEndpoints(new ApiClient({ fetchImpl })),
    isCurrent: () => true,
    signOut,
  };
  const view = render(<BackupExportPanel session={session} pending={pending} onSaveBlob={saveBlob} />);
  return { ...view, calls, pending, session, signOut, saveBlob, user: userEvent.setup({ delay: null }) };
}

describe('BackupExportPanel', () => {
  it('无任何备份与导出权限时展示明确的未授权空状态', async () => {
    setup({
      capabilities: {
        permissions: { backupRead: false, backupTrigger: false, accountExport: false },
        backupWorkerAvailable: false,
        accountExportAvailable: false,
      },
    });

    await screen.findByText(/当前管理员未获授予备份查看/);
    expect(screen.queryByRole('button', { name: '发起受控备份' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '发起账户导出' })).not.toBeInTheDocument();
  });

  it('发起备份遇 503 后保留原幂等键和载荷供原样重试', async () => {
    let attempts = 0;
    const { user, calls, pending } = setup({
      onTriggerBackup: () => {
        attempts += 1;
        if (attempts === 1) {
          return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, { status: 503 });
        }
        return Response.json({ data: makeBackupJob() }, { status: 201 });
      },
    });

    await user.click(await screen.findByRole('button', { name: '发起受控备份' }));
    await user.type(screen.getByLabelText(/备份用途/), '演示前留档');
    await user.click(screen.getByRole('button', { name: '提交备份申请' }));

    await screen.findByText(/有一笔受控备份操作待确认/);
    expect(pending.size).toBe(1);

    await user.click(screen.getByRole('button', { name: '核对并原键重试' }));
    await screen.findByText(/受控备份已完成/);
    expect(pending.size).toBe(0);

    const posts = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/admin/backups'));
    expect(posts).toHaveLength(2);
    expect(posts[0]?.key).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(posts[1]?.body).toEqual(posts[0]?.body);
  });

  it('发起单账户导出并触发加密文件下载，校验超限错误可丢弃待确认', async () => {
    const { user, saveBlob, pending } = setup({
      exportsPage: { items: [makeExportJob()], page: 1, total: 1 },
      onCreateExport: () =>
        Response.json(
          { error: { code: 'EXPORT_LIMIT_EXCEEDED', message: '账户导出时间范围最多 366 天' } },
          { status: 422 },
        ),
    });

    await user.click(await screen.findByRole('button', { name: '发起账户导出' }));
    await user.type(screen.getByLabelText(/目标用户 ID/), TARGET_USER_ID);
    await user.type(screen.getByLabelText(/导出用途/), '核对账目');
    await user.type(screen.getByLabelText(/开始日期/), '2025-01-01');
    await user.type(screen.getByLabelText(/结束日期/), '2026-12-01');
    await user.click(screen.getByRole('button', { name: '提交导出申请' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('账户导出时间范围最多 366 天');
    expect(pending.size).toBe(0);

    await user.click(screen.getByRole('button', { name: /取\s*消/ }));
    await user.click(screen.getByRole('button', { name: '下载加密导出' }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    expect(saveBlob.mock.calls[0]?.[1]).toBe(`${EXPORT_ID}.enc`);
  });

  it('会话 403 失效时登出且隔离不同管理员的待确认操作', async () => {
    const pending = new Map<string, PendingBackupExportOp>([
      ['other-admin', { key: 'x'.repeat(32), action: { kind: 'backup', body: { purpose: 'secret' } }, inFlight: false }],
    ]);
    const { signOut } = setup({ status: 403 }, pending);
    await waitFor(() => expect(signOut).toHaveBeenCalledWith('登录状态已失效，请重新登录'));
    expect(screen.queryByText(/有一笔受控备份操作待确认/)).not.toBeInTheDocument();
  });

  it('下载遭遇 404 时给出明确失败反馈且不触发保存', async () => {
    const { user, saveBlob } = setup({
      backups: { items: [makeBackupJob()], page: 1, total: 1 },
      onDownload: () =>
        Response.json({ error: { code: 'NOT_FOUND', message: '请求的资源不存在' } }, { status: 404 }),
    });

    await user.click(await screen.findByRole('button', { name: '下载加密备份集' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请求的资源不存在');
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it('账户导出遇 503 后重放返回 failed 快照时展示明确错误而非完成提示', async () => {
    let attempts = 0;
    const { user, pending } = setup({
      onCreateExport: () => {
        attempts += 1;
        if (attempts === 1) {
          return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, { status: 503 });
        }
        return Response.json(
          {
            data: makeExportJob({
              state: 'failed',
              recordCount: 10001,
              artifactDigest: null,
              artifactBytes: null,
              expiresAt: null,
              reason: 'record_limit_exceeded',
            }),
          },
          { status: 200 },
        );
      },
    });

    await user.click(await screen.findByRole('button', { name: '发起账户导出' }));
    await user.type(screen.getByLabelText(/目标用户 ID/), TARGET_USER_ID);
    await user.type(screen.getByLabelText(/导出用途/), '核对超限记录');
    await user.type(screen.getByLabelText(/开始日期/), '2026-01-01');
    await user.type(screen.getByLabelText(/结束日期/), '2026-12-01');
    await user.click(screen.getByRole('button', { name: '提交导出申请' }));

    await screen.findByText(/有一笔账户导出操作待确认/);
    expect(pending.size).toBe(1);

    await user.click(screen.getByRole('button', { name: '核对并原键重试' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('该时间窗口内记录数超过 10,000 条上限');
    expect(screen.queryByText(/账户导出已完成/)).not.toBeInTheDocument();
    expect(pending.size).toBe(0);
  });

  it('受控备份返回 running 状态时提示后台运行中且在提交期间禁止关闭弹窗', async () => {
    let release!: (resp: Response) => void;
    const deferred = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { user } = setup({
      onTriggerBackup: () => deferred,
    });

    await user.click(await screen.findByRole('button', { name: '发起受控备份' }));
    await user.type(screen.getByLabelText(/备份用途/), '异步留档');
    await user.click(screen.getByRole('button', { name: '提交备份申请' }));

    const cancelBtn = await screen.findByRole('button', { name: /取\s*消/ });
    expect(cancelBtn).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    release(
      Response.json(
        {
          data: makeBackupJob({
            state: 'running',
            recoveryPoint: null,
            manifestDigest: null,
            artifactDigest: null,
            artifactBytes: null,
            finishedAt: null,
          }),
        },
        { status: 202 },
      ),
    );

    expect(await screen.findByRole('status')).toHaveTextContent('受控备份任务已在后台运行');
    expect(screen.queryByText(/受控备份已完成/)).not.toBeInTheDocument();
  });

  it('翻页时查阅权限被收回，清除原记录与总数，刷新可重新核对权限', async () => {
    const { user } = setup({
      onListBackups: url => url.includes('page=2')
        ? Response.json({ error: { code: 'NOT_FOUND', message: '资源不存在' } }, { status: 404 })
        : Response.json({ data: { items: [makeBackupJob({ purpose: '权限变更前备份' })], page: 1, total: 23 } }),
    });
    await screen.findByText('共23条');
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('资源不存在');
    expect(screen.queryByText('共23条')).not.toBeInTheDocument();
    expect(screen.queryByText(/权限变更前备份/)).not.toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: /刷新状态与记录/ });
    expect(refresh).toBeEnabled();
    await user.click(refresh);
    expect(await screen.findByText('共23条')).toBeInTheDocument();
  });

  it('备份、账户导出与审计列表分别换页，互不影响', async () => {
    const job2 = 'c'.repeat(31) + '2';
    const export2 = 'd'.repeat(31) + '2';
    const audit1 = 'e'.repeat(32);
    const audit2 = 'e'.repeat(31) + '2';

    const { user, calls } = setup({
      onListBackups: (url) =>
        url.includes('page=2')
          ? Response.json({ data: { items: [makeBackupJob({ id: job2, purpose: '第二页备份' })], page: 2, total: 21 } })
          : Response.json({ data: { items: [makeBackupJob({ purpose: '第一页备份' })], page: 1, total: 21 } }),
      onListExports: (url) =>
        url.includes('page=2')
          ? Response.json({ data: { items: [makeExportJob({ id: export2, purpose: '第二页导出' })], page: 2, total: 21 } })
          : Response.json({ data: { items: [makeExportJob({ purpose: '第一页导出' })], page: 1, total: 21 } }),
      onListAudit: (url) =>
        url.includes('page=2')
          ? Response.json({
              data: {
                items: [
                  {
                    id: audit2,
                    actorId: ADMIN_ID,
                    operator: 'admin_a',
                    targetUserId: null,
                    jobId: job2,
                    scope: 'backup',
                    action: 'backup_second',
                    purpose: '第二页审计',
                    outcome: 'succeeded',
                    reason: null,
                    artifactDigest: null,
                    createdAt: '2026-12-01T00:00:00.000Z',
                  },
                ],
                page: 2, total: 21,
              },
            })
          : Response.json({
              data: {
                items: [
                  {
                    id: audit1,
                    actorId: ADMIN_ID,
                    operator: 'admin_a',
                    targetUserId: null,
                    jobId: JOB_ID,
                    scope: 'backup',
                    action: 'backup_first',
                    purpose: '第一页审计',
                    outcome: 'succeeded',
                    reason: null,
                    artifactDigest: null,
                    createdAt: '2026-12-01T01:00:00.000Z',
                  },
                ],
                page: 1, total: 21,
              },
            }),
    });

    await screen.findByText(/第一页备份/);
    await user.click(within(screen.getByRole('navigation', { name: '受控运维备份记录分页' })).getByRole('button', { name: '下一页' }));
    await screen.findByText(/第二页备份/);
    expect(screen.getByText(/第一页导出/)).toBeInTheDocument();
    expect(screen.getAllByText('共21条')).toHaveLength(3);
    expect(screen.queryByText(/第一页备份/)).not.toBeInTheDocument();

    await user.click(within(screen.getByRole('navigation', { name: '我的账户受控导出任务分页' })).getByRole('button', { name: '下一页' }));
    await screen.findByText(/第二页导出/);
    expect(screen.queryByText(/第一页导出/)).not.toBeInTheDocument();

    await user.click(within(screen.getByRole('navigation', { name: '备份与导出审计记录分页' })).getByRole('button', { name: '下一页' }));
    await screen.findByText(/backup_second/);
    expect(screen.queryByText(/backup_first/)).not.toBeInTheDocument();

    expect(calls.some((call) => call.url.endsWith('/admin/backups?page=2'))).toBe(true);
    expect(calls.some((call) => call.url.endsWith('/admin/account-exports?page=2'))).toBe(true);
    expect(calls.some((call) => call.url.endsWith('/admin/backup-export/audit?page=2'))).toBe(true);
  });
});
