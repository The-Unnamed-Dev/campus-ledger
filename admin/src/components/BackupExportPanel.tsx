import { Alert, Button, Card, Descriptions, Empty, Form, Input, List, Modal, Space, Spin, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyFailure } from '../announcements/pending';
import { ApiError, isSessionInvalid, newIdempotencyKey } from '../api/client';
import {
  auditScopeLabels,
  backupReasonLabels,
  backupStateLabels,
  type AccountExportJob,
  type AccountExportJobsPage,
  type BackupCapabilities,
  type BackupExportAuditPage,
  type BackupJob,
  type BackupJobsPage,
  type CreateAccountExportRequest,
  type PendingBackupExportAction,
  type PendingBackupExportOp,
  type TriggerBackupRequest,
} from '../api/backupExport';
import type { AdminSession } from '../session/useSession';

function defaultSaveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

function formatStateTag(state: BackupJob['state']): React.ReactElement {
  const color = state === 'succeeded' ? 'green' : state === 'failed' ? 'red' : state === 'expired' ? 'default' : 'blue';
  return <Tag color={color}>{backupStateLabels[state]}</Tag>;
}

function sameAction(a: PendingBackupExportAction, b: PendingBackupExportAction): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function BackupExportPanel({
  session,
  pending,
  onSaveBlob = defaultSaveBlob,
}: {
  session: AdminSession;
  pending: Map<string, PendingBackupExportOp>;
  onSaveBlob?: (blob: Blob, filename: string) => void;
}): React.ReactElement {
  const { endpoints, userId, isCurrent, signOut } = session;
  const [capabilities, setCapabilities] = useState<BackupCapabilities | null>(null);
  const [backups, setBackups] = useState<BackupJobsPage>({ items: [], nextBefore: null });
  const [exportsPage, setExportsPage] = useState<AccountExportJobsPage>({ items: [], nextBefore: null });
  const [audit, setAudit] = useState<BackupExportAuditPage>({ items: [], nextBefore: null });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState<'backup' | 'export' | 'audit' | null>(null);
  const [saving, setSaving] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [backupModalOpen, setBackupModalOpen] = useState(false);
  const [backupPurpose, setBackupPurpose] = useState('');

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [targetUserId, setTargetUserId] = useState('');
  const [exportPurpose, setExportPurpose] = useState('');
  const [startOn, setStartOn] = useState('');
  const [endOn, setEndOn] = useState('');

  const generation = useRef({ request: 0 });
  const writing = useRef(false);
  const loadingMoreRef = useRef(false);

  const handleFailure = useCallback(
    (cause: unknown, fallback: string) => {
      if (!isCurrent()) return;
      if (isSessionInvalid(cause)) {
        signOut('登录状态已失效，请重新登录');
      } else {
        setError(cause instanceof ApiError ? cause.message : fallback);
      }
    },
    [isCurrent, signOut],
  );

  const refresh = useCallback(async (): Promise<boolean> => {
    const sequence = ++generation.current.request;
    setLoading(true);
    setError('');
    try {
      const caps = await endpoints.backupCapabilities();
      if (!isCurrent() || generation.current.request !== sequence) return false;
      setCapabilities(caps);

      const { backupRead, backupTrigger, accountExport } = caps.permissions;
      if (!backupRead && !backupTrigger && !accountExport) {
        setBackups({ items: [], nextBefore: null });
        setExportsPage({ items: [], nextBefore: null });
        setAudit({ items: [], nextBefore: null });
        return true;
      }

      const [nextBackups, nextExports, nextAudit] = await Promise.all([
        backupRead ? endpoints.backups() : Promise.resolve<BackupJobsPage>({ items: [], nextBefore: null }),
        accountExport ? endpoints.accountExports() : Promise.resolve<AccountExportJobsPage>({ items: [], nextBefore: null }),
        endpoints.backupExportAudit(),
      ]);
      if (!isCurrent() || generation.current.request !== sequence) return false;
      setBackups(nextBackups);
      setExportsPage(nextExports);
      setAudit(nextAudit);
      return true;
    } catch (cause) {
      if (generation.current.request === sequence) {
        handleFailure(cause, '加载备份与导出配置失败，请稍后重试。');
      }
      return false;
    } finally {
      if (isCurrent() && generation.current.request === sequence) {
        setLoading(false);
      }
    }
  }, [endpoints, handleFailure, isCurrent]);

  useEffect(() => {
    void refresh();
    const current = generation.current;
    return () => {
      current.request++;
    };
  }, [refresh]);

  const executeWrite = async (action?: PendingBackupExportAction) => {
    if (writing.current || !isCurrent()) return;
    const previous = pending.get(userId);
    if (previous?.inFlight) return;
    if (!previous && !action) return;
    if (previous && action && !sameAction(previous.action, action)) {
      setError('当前存在未确认操作，请先使用原键与原内容重试待确认操作。');
      return;
    }

    const attempt: PendingBackupExportOp = previous ?? {
      key: newIdempotencyKey(),
      action: action!,
      inFlight: false,
    };
    pending.set(userId, attempt);
    attempt.inFlight = true;
    writing.current = true;
    setSaving(true);
    setError('');
    setNotice('');

    let outcomeError = '';
    let outcomeNotice = '';
    let committed = false;

    try {
      if (attempt.action.kind === 'backup') {
        const job = await endpoints.triggerBackup(attempt.action.body, attempt.key);
        committed = true;
        if (pending.get(userId) === attempt) pending.delete(userId);
        if (!isCurrent()) return;
        setBackupModalOpen(false);
        setBackupPurpose('');
        if (job.state === 'failed') {
          outcomeError = job.reason
            ? (backupReasonLabels[job.reason] ?? `受控备份失败：${job.reason}`)
            : '受控备份执行失败，请查看任务列表或联系运维。';
        } else if (job.state === 'succeeded') {
          outcomeNotice = `受控备份已完成：${job.recoveryPoint ?? job.id}`;
        } else {
          outcomeNotice = `受控备份任务已在后台运行（任务 ${job.id}，状态：${backupStateLabels[job.state]}），请稍后点击刷新查看结果。`;
        }
      } else {
        const job = await endpoints.createAccountExport(attempt.action.body, attempt.key);
        committed = true;
        if (pending.get(userId) === attempt) pending.delete(userId);
        if (!isCurrent()) return;
        setExportModalOpen(false);
        setTargetUserId('');
        setExportPurpose('');
        setStartOn('');
        setEndOn('');
        if (job.state === 'failed') {
          outcomeError = job.reason
            ? (backupReasonLabels[job.reason] ?? `账户导出失败：${job.reason}`)
            : '账户导出执行失败，请核对日期范围或导出阈值。';
        } else if (job.state === 'succeeded') {
          outcomeNotice = `账户导出已完成，共 ${job.recordCount ?? 0} 条记录，24 小时内有效。`;
        } else {
          outcomeNotice = `账户导出任务已记录（状态：${backupStateLabels[job.state]}），请稍后刷新查看结果。`;
        }
      }
    } catch (cause) {
      const decision = classifyFailure({ status: cause instanceof ApiError ? cause.status : 0 });
      if (decision === 'discard') {
        if (pending.get(userId) === attempt) pending.delete(userId);
        if (isCurrent() && !isSessionInvalid(cause)) {
          await refresh();
        }
        handleFailure(cause, '提交操作失败，请核对输入。');
      } else if (decision === 'retain') {
        if (isCurrent()) {
          setError('操作结果未确认。请核对任务记录，或使用原键与原内容重试。');
        }
      } else {
        handleFailure(cause, '操作失败。');
      }
    } finally {
      attempt.inFlight = false;
      writing.current = false;
      if (isCurrent()) setSaving(false);
    }

    if (committed && isCurrent()) {
      await refresh();
      if (!isCurrent()) return;
      if (outcomeError) {
        setError(outcomeError);
      } else if (outcomeNotice) {
        setNotice(outcomeNotice);
      }
    }
  };

  const handleDownload = async (kind: 'backup' | 'account_export', id: string) => {
    if (downloadingId !== null || !isCurrent()) return;
    setDownloadingId(id);
    setError('');
    setNotice('');
    try {
      const { blob, filename } =
        kind === 'backup' ? await endpoints.downloadBackup(id) : await endpoints.downloadAccountExport(id);
      if (!isCurrent()) return;
      onSaveBlob(blob, filename);
      setNotice(`已开始下载加密产物 ${filename}。`);
      await refresh();
    } catch (cause) {
      handleFailure(cause, '下载加密产物失败，请核对权限、期限或完整性。');
    } finally {
      if (isCurrent()) setDownloadingId(null);
    }
  };

  const loadMore = async (kind: 'backup' | 'export' | 'audit') => {
    const cursor =
      kind === 'backup' ? backups.nextBefore : kind === 'export' ? exportsPage.nextBefore : audit.nextBefore;
    if (!cursor || loadingMoreRef.current || !isCurrent()) return;
    const sequence = generation.current.request;
    loadingMoreRef.current = true;
    setLoadingMore(kind);
    setError('');
    try {
      if (kind === 'backup') {
        const page = await endpoints.backups(cursor);
        if (!isCurrent() || generation.current.request !== sequence) return;
        setBackups((prev) => ({
          items: [...prev.items, ...page.items.filter((row) => !prev.items.some((existing) => existing.id === row.id))],
          nextBefore: page.nextBefore,
        }));
      } else if (kind === 'export') {
        const page = await endpoints.accountExports(cursor);
        if (!isCurrent() || generation.current.request !== sequence) return;
        setExportsPage((prev) => ({
          items: [...prev.items, ...page.items.filter((row) => !prev.items.some((existing) => existing.id === row.id))],
          nextBefore: page.nextBefore,
        }));
      } else {
        const page = await endpoints.backupExportAudit(cursor);
        if (!isCurrent() || generation.current.request !== sequence) return;
        setAudit((prev) => ({
          items: [...prev.items, ...page.items.filter((row) => !prev.items.some((existing) => existing.id === row.id))],
          nextBefore: page.nextBefore,
        }));
      }
    } catch (cause) {
      if (generation.current.request === sequence) {
        handleFailure(cause, '加载更多记录失败，请稍后重试。');
      }
    } finally {
      loadingMoreRef.current = false;
      if (isCurrent()) setLoadingMore(null);
    }
  };

  const submitBackup = () => {
    const trimmed = backupPurpose.trim();
    if (!trimmed) {
      setError('请填写备份申请用途。');
      return;
    }
    const body: TriggerBackupRequest = { purpose: trimmed };
    void executeWrite({ kind: 'backup', body });
  };

  const submitExport = () => {
    const trimmedTarget = targetUserId.trim();
    const trimmedPurpose = exportPurpose.trim();
    if (!/^[a-f0-9]{32}$/.test(trimmedTarget)) {
      setError('目标用户 ID 必须是 32 位小写十六进制字符串。');
      return;
    }
    if (!trimmedPurpose || !/^\d{4}-\d{2}-\d{2}$/.test(startOn) || !/^\d{4}-\d{2}-\d{2}$/.test(endOn)) {
      setError('请填写完整导出用途与起止业务日期（YYYY-MM-DD）。');
      return;
    }
    const body: CreateAccountExportRequest = {
      targetUserId: trimmedTarget,
      purpose: trimmedPurpose,
      startOn,
      endOn,
    };
    void executeWrite({ kind: 'account_export', body });
  };

  const awaiting = pending.get(userId);
  const perms = capabilities?.permissions;
  const hasAnyPermission = Boolean(perms && (perms.backupRead || perms.backupTrigger || perms.accountExport));
  const modalOpen = backupModalOpen || exportModalOpen;

  return (
    <section aria-labelledby="backup-export-heading">
      <Typography.Title id="backup-export-heading" level={2}>
        备份与受控数据导出
      </Typography.Title>
      <Typography.Paragraph>
        管理员按最小权限分别查看/触发运维备份或导出单账户已入账记录。所有导出产物均经服务端加密且 24 小时后自动失效，下载与操作均持久化审计。
      </Typography.Paragraph>

      {error && !modalOpen && <Alert role="alert" type="error" message={error} className="login-notice" />}
      <p role="status">{modalOpen ? '' : notice}</p>

      {awaiting && (
        <Alert
          type="warning"
          className="login-notice"
          message={`有一笔${awaiting.action.kind === 'backup' ? '受控备份' : '账户导出'}操作待确认`}
          action={
            <Button loading={saving} disabled={saving} onClick={() => void executeWrite()}>
              核对并原键重试
            </Button>
          }
        />
      )}

      <Space wrap className="announcement-actions">
        <Button loading={loading} disabled={saving} onClick={() => void refresh()}>
          刷新状态与记录
        </Button>
        {perms?.backupTrigger && (
          <Button
            type="primary"
            disabled={saving || loading || Boolean(awaiting) || !capabilities?.backupWorkerAvailable}
            onClick={() => {
              setError('');
              setBackupModalOpen(true);
            }}
          >
            发起受控备份
          </Button>
        )}
        {perms?.accountExport && (
          <Button
            type="primary"
            disabled={saving || loading || Boolean(awaiting) || !capabilities?.accountExportAvailable}
            onClick={() => {
              setError('');
              setExportModalOpen(true);
            }}
          >
            发起账户导出
          </Button>
        )}
      </Space>

      {loading && capabilities === null && <Spin aria-label="加载备份与导出能力" />}

      {capabilities && !hasAnyPermission && (
        <Card>
          <Empty description="当前管理员未获授予备份查看、备份申请或账户导出权限。请联系运维通过 CLI 授权脚本分配最小权限。" />
        </Card>
      )}

      {capabilities && hasAnyPermission && (
        <Space direction="vertical" size="large" className="backup-export-sections">
          <Descriptions
            column={1}
            items={[
              { key: 'backupRead', label: '备份查阅权限', children: perms?.backupRead ? '已授权' : '未授权' },
              { key: 'backupTrigger', label: '备份申请权限', children: perms?.backupTrigger ? '已授权' : '未授权' },
              { key: 'accountExport', label: '账户导出权限', children: perms?.accountExport ? '已授权' : '未授权' },
              {
                key: 'worker',
                label: '受限备份 Worker',
                children: capabilities.backupWorkerAvailable ? '已配置就绪' : '未启用（发起与取件将返回 503）',
              },
              {
                key: 'exportDir',
                label: '账户加密导出存储',
                children: capabilities.accountExportAvailable ? '已配置就绪' : '未启用（导出与下载将返回 503）',
              },
            ]}
          />

          {(perms?.backupRead || perms?.backupTrigger) && (
            <div>
              <Typography.Title level={3}>受控运维备份记录</Typography.Title>
              {!perms?.backupRead ? (
                <Alert type="info" message="当前仅具备份申请权限，未获备份查阅与下载权限。" />
              ) : (
                <List
                  dataSource={backups.items}
                  rowKey="id"
                  locale={{ emptyText: '暂无受控备份记录' }}
                  loadMore={
                    backups.nextBefore ? (
                      <div style={{ marginTop: 12 }}>
                        <Button
                          loading={loadingMore === 'backup'}
                          disabled={loadingMore !== null || saving || loading}
                          onClick={() => void loadMore('backup')}
                        >
                          加载更多备份记录
                        </Button>
                      </div>
                    ) : null
                  }
                  renderItem={(job) => (
                    <List.Item>
                      <Space direction="vertical">
                        <Space wrap>
                          <Typography.Text strong>任务 {job.id}</Typography.Text>
                          {formatStateTag(job.state)}
                          {job.recoveryPoint && <Typography.Text>恢复点：{job.recoveryPoint}</Typography.Text>}
                        </Space>
                        <Typography.Text>用途：{job.purpose}</Typography.Text>
                        <Typography.Text>
                          发起人：{job.actorId} · 创建时间：{new Date(job.createdAt).toLocaleString()}
                        </Typography.Text>
                        {job.artifactDigest && <Typography.Text>产物摘要：{job.artifactDigest}</Typography.Text>}
                        {job.reason && (
                          <Typography.Text>{backupReasonLabels[job.reason] ?? `失败原因：${job.reason}`}</Typography.Text>
                        )}
                        {job.state === 'succeeded' && (
                          <Button
                            loading={downloadingId === job.id}
                            disabled={downloadingId !== null || !capabilities.backupWorkerAvailable}
                            onClick={() => void handleDownload('backup', job.id)}
                          >
                            下载加密备份集
                          </Button>
                        )}
                      </Space>
                    </List.Item>
                  )}
                />
              )}
            </div>
          )}

          {perms?.accountExport && (
            <div>
              <Typography.Title level={3}>我的账户受控导出任务</Typography.Title>
              <List
                dataSource={exportsPage.items}
                rowKey="id"
                locale={{ emptyText: '暂无账户导出记录' }}
                loadMore={
                  exportsPage.nextBefore ? (
                    <div style={{ marginTop: 12 }}>
                      <Button
                        loading={loadingMore === 'export'}
                        disabled={loadingMore !== null || saving || loading}
                        onClick={() => void loadMore('export')}
                      >
                        加载更多导出任务
                      </Button>
                    </div>
                  ) : null
                }
                renderItem={(job: AccountExportJob) => (
                  <List.Item>
                    <Space direction="vertical">
                      <Space wrap>
                        <Typography.Text strong>导出 {job.id}</Typography.Text>
                        {formatStateTag(job.state)}
                        <Typography.Text>目标用户：{job.targetUserId}</Typography.Text>
                      </Space>
                      <Typography.Text>
                        日期范围：{job.startOn} 至 {job.endOn} · 记录数：{job.recordCount ?? '—'}
                      </Typography.Text>
                      <Typography.Text>用途：{job.purpose}</Typography.Text>
                      {job.expiresAt && (
                        <Typography.Text>有效期至：{new Date(job.expiresAt).toLocaleString()}</Typography.Text>
                      )}
                      {job.artifactDigest && <Typography.Text>密文摘要：{job.artifactDigest}</Typography.Text>}
                      {job.reason && (
                        <Typography.Text>{backupReasonLabels[job.reason] ?? `状态说明：${job.reason}`}</Typography.Text>
                      )}
                      {job.state === 'succeeded' && (
                        <Button
                          loading={downloadingId === job.id}
                          disabled={downloadingId !== null || !capabilities.accountExportAvailable}
                          onClick={() => void handleDownload('account_export', job.id)}
                        >
                          下载加密导出
                        </Button>
                      )}
                    </Space>
                  </List.Item>
                )}
              />
            </div>
          )}

          <div>
            <Typography.Title level={3}>备份与导出审计记录</Typography.Title>
            <List
              dataSource={audit.items}
              rowKey="id"
              locale={{ emptyText: '暂无审计记录' }}
              loadMore={
                audit.nextBefore ? (
                  <div style={{ marginTop: 12 }}>
                    <Button
                      loading={loadingMore === 'audit'}
                      disabled={loadingMore !== null || saving || loading}
                      onClick={() => void loadMore('audit')}
                    >
                      加载更多审计记录
                    </Button>
                  </div>
                ) : null
              }
              renderItem={(row) => (
                <List.Item>
                  <Space direction="vertical">
                    <Space wrap>
                      <Tag>{auditScopeLabels[row.scope] ?? row.scope}</Tag>
                      <Typography.Text strong>{row.action}</Typography.Text>
                      <Typography.Text>结果：{row.outcome}</Typography.Text>
                    </Space>
                    <Typography.Text>
                      操作者：{row.operator} · 时间：{new Date(row.createdAt).toLocaleString()}
                    </Typography.Text>
                    {row.targetUserId && <Typography.Text>目标用户：{row.targetUserId}</Typography.Text>}
                    {row.purpose && <Typography.Text>用途：{row.purpose}</Typography.Text>}
                    {row.artifactDigest && <Typography.Text>摘要：{row.artifactDigest}</Typography.Text>}
                    {row.reason && <Typography.Text>说明：{backupReasonLabels[row.reason] ?? row.reason}</Typography.Text>}
                  </Space>
                </List.Item>
              )}
            />
          </div>
        </Space>
      )}

      <Modal
        open={backupModalOpen}
        title="发起受控运维备份"
        closable={!saving}
        keyboard={!saving}
        maskClosable={!saving}
        onCancel={() => {
          if (!saving) setBackupModalOpen(false);
        }}
        footer={null}
        destroyOnHidden
      >
        {error && backupModalOpen && <Alert role="alert" type="error" message={error} className="login-notice" />}
        <Form layout="vertical" onFinish={submitBackup}>
          <Form.Item label="备份用途" htmlFor="backup-purpose-input" required>
            <Input
              id="backup-purpose-input"
              maxLength={120}
              value={backupPurpose}
              onChange={(event) => setBackupPurpose(event.target.value)}
              placeholder="例如：发版前停写留档"
            />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit" loading={saving} disabled={saving}>
              提交备份申请
            </Button>
            <Button onClick={() => setBackupModalOpen(false)} disabled={saving}>
              取消
            </Button>
          </Space>
        </Form>
      </Modal>

      <Modal
        open={exportModalOpen}
        title="发起单账户受控导出"
        closable={!saving}
        keyboard={!saving}
        maskClosable={!saving}
        onCancel={() => {
          if (!saving) setExportModalOpen(false);
        }}
        footer={null}
        destroyOnHidden
      >
        {error && exportModalOpen && <Alert role="alert" type="error" message={error} className="login-notice" />}
        <Form layout="vertical" onFinish={submitExport}>
          <Form.Item label="目标用户 ID" htmlFor="export-target-id-input" required>
            <Input
              id="export-target-id-input"
              maxLength={32}
              value={targetUserId}
              onChange={(event) => setTargetUserId(event.target.value)}
              placeholder="32 位十六进制不可变用户 ID"
            />
          </Form.Item>
          <Form.Item label="导出用途" htmlFor="export-purpose-input" required>
            <Input
              id="export-purpose-input"
              maxLength={120}
              value={exportPurpose}
              onChange={(event) => setExportPurpose(event.target.value)}
              placeholder="例如：核对用户申诉账目"
            />
          </Form.Item>
          <Form.Item label="开始日期" htmlFor="export-start-on-input" required>
            <Input
              id="export-start-on-input"
              maxLength={10}
              value={startOn}
              onChange={(event) => setStartOn(event.target.value)}
              placeholder="YYYY-MM-DD"
            />
          </Form.Item>
          <Form.Item label="结束日期" htmlFor="export-end-on-input" required>
            <Input
              id="export-end-on-input"
              maxLength={10}
              value={endOn}
              onChange={(event) => setEndOn(event.target.value)}
              placeholder="YYYY-MM-DD（窗口最多 366 天）"
            />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit" loading={saving} disabled={saving}>
              提交导出申请
            </Button>
            <Button onClick={() => setExportModalOpen(false)} disabled={saving}>
              取消
            </Button>
          </Space>
        </Form>
      </Modal>
    </section>
  );
}
