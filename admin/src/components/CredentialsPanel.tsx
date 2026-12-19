import { RecordList } from './RecordList';
import { PAGE_SIZE } from '../api/page';
import { Alert, Button, Descriptions, Empty, Form, Input, List, Modal, Space, Spin, Tag, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyFailure } from '../announcements/pending';
import { ApiError, isSessionInvalid, newIdempotencyKey } from '../api/client';
import { credentialActionLabels, credentialReasonLabels, credentialStateLabels,
  type CredentialAudit, type CredentialChange, type CredentialPool, type CredentialReceipt,
  type PendingCredentialChange } from '../api/credentials';
import type { AdminSession } from '../session/useSession';

export function CredentialsPanel({ session, pending }: {
  session: AdminSession;
  pending: Map<string, PendingCredentialChange>;
}): React.ReactElement {
  const { endpoints, userId, isCurrent, signOut } = session;
  const [pool, setPool] = useState<CredentialPool | null>(null);
  const [audit, setAudit] = useState<CredentialAudit | null>(null);
  const [slotPage, setSlotPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<{ action: 'add' | 'replace'; slot?: number } | null>(null);
  const [candidate, setCandidate] = useState('');
  const writing = useRef(false);
  const paging = useRef(false);
  const generation = useRef({ request: 0 });

  const fail = useCallback((cause: unknown) => {
    if (!isCurrent()) return;
    if (isSessionInvalid(cause)) signOut('登录状态已失效，请重新登录');
    else setError(cause instanceof ApiError ? cause.message : '请求失败，请稍后重试。');
  }, [isCurrent, signOut]);

  const refresh = useCallback(async () => {
    const sequence = ++generation.current.request;
    setLoading(true);
    setError('');
    try {
      const [next, records] = await Promise.all([endpoints.credentials(), endpoints.credentialAudit()]);
      if (!isCurrent() || generation.current.request !== sequence) return;
      setPool(next);
      setSlotPage(1);
      setAudit(records);
    } catch (cause) { if (generation.current.request === sequence) fail(cause); }
    finally { if (isCurrent() && generation.current.request === sequence) setLoading(false); }
  }, [endpoints, fail, isCurrent]);

  useEffect(() => {
    void refresh();
    const current = generation.current;
    return () => { current.request++; };
  }, [refresh]);

  const finish = async (receipt: CredentialReceipt, attempt: PendingCredentialChange) => {
    if (receipt.state === 'validating') {
      if (isCurrent()) setNotice('原操作仍在验证，请稍后核对，不会重复发送。');
      return;
    }
    if (pending.get(userId) === attempt) pending.delete(userId);
    if (!isCurrent()) return;
    setCandidate('');
    setEditor(null);
    setNotice(receipt.reason ? credentialReasonLabels[receipt.reason] ?? '操作已结束，请核对记录。' :
      receipt.state === 'verified' ? '候选密钥验证通过，尚未加入托管池。' : '密钥配置已生效。');
    await refresh();
  };

  const run = async (change?: CredentialChange) => {
    if (writing.current || !isCurrent()) return;
    const previous = pending.get(userId);
    if (previous?.inFlight) return;
    if (!previous && !change) return;
    if (previous && change && JSON.stringify(previous.change) !== JSON.stringify(change)) {
      setError('请先核对原操作结果。');
      return;
    }
    const attempt = previous ?? { key: newIdempotencyKey(), change: change!, inFlight: false };
    pending.set(userId, attempt);
    writing.current = true;
    attempt.inFlight = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      // A lost response is reconciled before any retry. Only a confirmed missing record may
      // resubmit the original key and payload; a validating/unknown record never resends AI.
      const known = previous ? await endpoints.credentialOperation(attempt.key) : null;
      const receipt = known ?? await endpoints.changeCredential(attempt.change, attempt.key);
      await finish(receipt, attempt);
    } catch (cause) {
      const decision = classifyFailure({ status: cause instanceof ApiError ? cause.status : 0 });
      if (decision === 'discard') {
        if (pending.get(userId) === attempt) pending.delete(userId);
        if (isCurrent()) await refresh();
        fail(cause);
      } else if (decision === 'retain' && isCurrent()) {
        setError('操作结果未确认。请核对原操作，确认前保留原键和原内容。');
      } else fail(cause);
    } finally {
      attempt.inFlight = false;
      writing.current = false;
      if (isCurrent()) setSaving(false);
    }
  };

  const loadAudit = async (number: number) => {
    if (paging.current || !isCurrent()) return;
    paging.current = true;
    const sequence = generation.current.request;
    setLoading(true);
    setError('');
    try {
      const records = await endpoints.credentialAudit(number);
      if (isCurrent() && generation.current.request === sequence) setAudit(records);
    } catch (cause) {
      if (generation.current.request === sequence) fail(cause);
    } finally {
      paging.current = false;
      if (isCurrent() && generation.current.request === sequence) setLoading(false);
    }
  };

  const awaiting = pending.has(userId);
  const disabled = saving || loading || awaiting;
  const saveCandidate = (verify = false) => {
    if (!pool || !editor) return;
    const change: CredentialChange = verify ? { action: 'verify', revision: pool.revision, key: candidate } :
      editor.action === 'replace' ? { action: 'replace', revision: pool.revision, slot: editor.slot!, key: candidate } :
        { action: 'add', revision: pool.revision, key: candidate };
    void run(change);
  };

  return <section aria-labelledby="credentials-heading">
    <Typography.Title id="credentials-heading" level={2}>小禾密钥管理</Typography.Title>
    <Typography.Paragraph>问答与 AI 分类共用本环境托管凭据。验证只使用合成输入，计入项目预算，不扣用户积分。</Typography.Paragraph>
    {error && editor === null && <Alert role="alert" type="error" message={error} />}
    <p role="status">{editor === null ? notice : ''}</p>
    {awaiting && <Alert type="warning" message="有一笔密钥操作待确认" action={
      <Button loading={saving} onClick={() => void run()}>核对原操作</Button>} />}
    <Space wrap className="announcement-actions">
      <Button type="primary" disabled={disabled || pool === null} onClick={() => { setCandidate(''); setEditor({ action: 'add' }); }}>添加密钥</Button>
      <Button loading={loading} disabled={saving} onClick={() => void refresh()}>刷新配置与记录</Button>
    </Space>
    {loading && pool === null && <Spin aria-label="加载密钥配置" />}
    {pool && <>
      <Descriptions column={1} items={[
        { key: 'environment', label: '环境', children: pool.environment },
        { key: 'model', label: '模型', children: pool.model },
        { key: 'revision', label: '配置版本', children: 'v' + pool.revision },
        { key: 'count', label: '已启用密钥', children: pool.enabledCount },
        { key: 'pause', label: '模型服务', children: pool.paused ? '已暂停新发' : '已开启' },
      ]} />
      <RecordList title="密钥列表" data={{ page: slotPage, total: pool.items.length }}
        disabled={loading || saving} onChange={setSlotPage}>
        <List
          locale={{ emptyText: <Empty description="托管池为空，小禾暂不可用。请添加有效密钥。" /> }}
          dataSource={pool.items.slice((slotPage - 1) * PAGE_SIZE, slotPage * PAGE_SIZE)}
          rowKey="slot" renderItem={slot => <List.Item>
            <Space direction="vertical">
              <Space wrap><Typography.Text strong>槽位 {slot.slot}</Typography.Text>
                <Tag>{slot.requiresReplacement ? '需替换为华为云密钥' : slot.enabled ? '已启用' : '已停用'}</Tag>
                <Typography.Text>{slot.version}</Typography.Text></Space>
              <Typography.Text>验证时间：{new Date(slot.verifiedAt).toLocaleString()}</Typography.Text>
              <Space wrap>
                <Button disabled={disabled} onClick={() => { setCandidate(''); setEditor({ action: 'replace', slot: slot.slot }); }}>替换槽位 {slot.slot}</Button>
                {!slot.requiresReplacement && <Button disabled={disabled} danger={slot.enabled} onClick={() => void run({
                  action: slot.enabled ? 'disable' : 'enable', revision: pool.revision, slot: slot.slot,
                })}>{slot.enabled ? '停用' : '验证并启用'}槽位 {slot.slot}</Button>}
              </Space>
            </Space>
          </List.Item>} />
      </RecordList>
    </>}
    <RecordList title="操作记录" data={audit} disabled={loading || saving} onChange={loadAudit}>
      <List dataSource={audit?.items ?? []} rowKey={row => row.actorId + ':' + row.operationKey} locale={{ emptyText: audit ? '暂无操作记录' : null }}
        renderItem={row => <List.Item><Space direction="vertical">
          <Typography.Text>{credentialActionLabels[row.action] ?? '密钥操作'} · {credentialStateLabels[row.state]} · 配置 v{row.revision}</Typography.Text>
          <Typography.Text>操作者：{row.actorId} · {new Date(row.createdAt).toLocaleString()} · {row.slot === null ? '候选验证' : '槽位 ' + row.slot}</Typography.Text>
          {row.reason && <Typography.Text>{credentialReasonLabels[row.reason] ?? '请核对原操作'}</Typography.Text>}
        </Space></List.Item>} />
    </RecordList>
    <Modal open={editor !== null} title={editor?.action === 'replace' ? '替换槽位 ' + editor.slot : '添加密钥'}
      footer={null} destroyOnHidden closable={!saving && !awaiting} keyboard={!saving && !awaiting}
      onCancel={() => { if (!saving && !awaiting) { setEditor(null); setCandidate(''); } }}>
      {error && <Alert role="alert" type="error" message={error} />}
      <p role="status">{notice}</p>
      <Form layout="vertical" onFinish={() => saveCandidate()}>
        <Form.Item label="候选密钥" htmlFor="credential-candidate">
          <Input.Password id="credential-candidate" value={candidate} visibilityToggle={false} autoComplete="off"
            maxLength={256} disabled={disabled} onChange={event => setCandidate(event.target.value)} />
        </Form.Item>
        <Typography.Paragraph>通过验证后才会改变配置；验证失败保留原配置。每次验证会消耗项目模型预算。</Typography.Paragraph>
        <Space wrap>
          <Button disabled={disabled || !/^[A-Za-z0-9_-]{16,256}$/.test(candidate)} onClick={() => saveCandidate(true)}>仅验证候选</Button>
          <Button type="primary" htmlType="submit" loading={saving} disabled={disabled || !/^[A-Za-z0-9_-]{16,256}$/.test(candidate)}>
            {editor?.action === 'replace' ? '验证并替换' : '验证并添加'}
          </Button>
          {awaiting && <Button loading={saving} onClick={() => void run()}>核对原操作</Button>}
        </Space>
      </Form>
    </Modal>
  </section>;
}
