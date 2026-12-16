import { Alert, Button, Descriptions, Form, Input, List, Modal, Space, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyFailure } from '../announcements/pending';
import { ApiError, isSessionInvalid, newIdempotencyKey } from '../api/client';
import type { AuditEntry, AuditPage, ManagedUser, PendingUserChange, UserChange, UsersPage } from '../api/users';
import type { AdminSession } from '../session/useSession';

const EMPTY: UsersPage = { items: [], nextBefore: null };
const filters = [['account', '账号前缀'], ['id', '用户 ID'], ['nickname', '昵称'], ['from', '注册起日'], ['to', '注册截止日（含）']] as const;

function actorLabel(entry: AuditEntry): string {
  if (entry.actorAccount === null) return entry.actorId;
  return entry.actorNickname ? `${entry.actorAccount}（${entry.actorNickname}）` : entry.actorAccount;
}

export function UsersPanel({ session, pending }: {
  session: AdminSession;
  pending: Map<string, PendingUserChange>;
}): React.ReactElement {
  const { endpoints, userId, isCurrent, signOut } = session;
  const [page, setPage] = useState(EMPTY);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<{ user: ManagedUser; kind: 'profile' | 'status' | 'audit' } | null>(null);
  const [audit, setAudit] = useState<AuditPage | null>(null);
  const [auditMore, setAuditMore] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [saving, setSaving] = useState(false);
  const sequences = useRef({ request: 0, details: 0 });
  const writing = useRef(false);
  const status = useRef<HTMLParagraphElement>(null);
  const [focusNotice, setFocusNotice] = useState(false);

  const handleError = useCallback((error: unknown, report: (value: string) => void) => {
    if (!isCurrent()) return;
    if (isSessionInvalid(error)) signOut('登录状态已失效，请重新登录');
    else report(error instanceof Error ? error.message : '操作失败');
  }, [isCurrent, signOut]);

  const load = useCallback(async (search: string, before?: string) => {
    const sequence = ++sequences.current.request;
    const params = new URLSearchParams(search);
    if (before !== undefined) params.set('before', before);
    setLoading(true);
    setMessage('');
    try {
      const next = await endpoints.users(params.toString());
      if (sequences.current.request !== sequence || !isCurrent()) return;
      setPage((previous) => before === undefined ? next : { ...next, items: [...previous.items, ...next.items] });
    } catch (error) {
      if (sequences.current.request === sequence) handleError(error, setMessage);
    } finally {
      if (sequences.current.request === sequence && isCurrent()) setLoading(false);
    }
  }, [endpoints, handleError, isCurrent]);

  useEffect(() => {
    void load('');
    const activeSequences = sequences.current;
    return () => { activeSequences.request++; activeSequences.details++; };
  }, [load]);

  useEffect(() => {
    if (focusNotice && !loading) status.current?.focus();
  }, [focusNotice, loading]);

  const open = async (user: ManagedUser, kind: 'profile' | 'status' | 'audit') => {
    const sequence = ++sequences.current.details;
    setEditor({ user, kind });
    setDialogError('');
    setAudit(null);
    setAuditMore(false);
    if (kind !== 'audit') return;
    try {
      const page = await endpoints.userAudit(user.id);
      if (sequences.current.details === sequence && isCurrent()) setAudit(page);
    } catch (error) {
      if (sequences.current.details === sequence) handleError(error, setDialogError);
    }
  };

  const loadMoreAudit = async (user: ManagedUser) => {
    if (audit === null || audit.nextBefore === null || auditMore) return;
    const sequence = sequences.current.details;
    const before = audit.nextBefore;
    setAuditMore(true);
    setDialogError('');
    try {
      const next = await endpoints.userAudit(user.id, before);
      if (sequences.current.details === sequence && isCurrent()) {
        setAudit((previous) => previous === null ? next
          : { ...next, items: [...previous.items, ...next.items] });
      }
    } catch (error) {
      if (sequences.current.details === sequence) handleError(error, setDialogError);
    } finally {
      if (sequences.current.details === sequence && isCurrent()) setAuditMore(false);
    }
  };

  const save = async (change: UserChange) => {
    if (writing.current || !isCurrent()) return;
    const previous = pending.get(userId);
    if (previous !== undefined && JSON.stringify(previous.change) !== JSON.stringify(change)) {
      setDialogError('尚有结果未确认的操作，请先以原内容重试。');
      return;
    }
    if (previous?.inFlight) return;
    const key = previous?.key ?? newIdempotencyKey();
    const attempt = { change, key, inFlight: true };
    pending.set(userId, attempt);
    writing.current = true;
    setSaving(true);
    setDialogError('');
    setMessage('');
    try {
      await endpoints.changeUser(change, key);
      pending.delete(userId);
      if (!isCurrent()) return;
      setEditor(null);
      setNotice('已保存变更。');
      setFocusNotice(true);
      await load(query);
    } catch (error) {
      const decision = classifyFailure({ status: error instanceof ApiError ? error.status : 0 });
      if (decision === 'discard') pending.delete(userId);
      if (decision === 'retain' && isCurrent()) {
        setDialogError('操作结果未确认。请以原内容重试。');
        setMessage('操作结果未确认。请以原内容重试。');
      } else handleError(error, editor === null ? setMessage : setDialogError);
    } finally {
      attempt.inFlight = false;
      writing.current = false;
      if (isCurrent()) setSaving(false);
    }
  };

  const profile = editor?.user.profile;
  const pendingChange = pending.get(userId);
  return (
    <section aria-labelledby="users-heading">
      <Typography.Title id="users-heading" level={2}>用户管理</Typography.Title>
      <Form layout="inline" className="user-filters" onFinish={(values: Record<string, string | undefined>) => {
        const params = new URLSearchParams();
        for (const [name] of filters) {
          const value = values[name]?.trim();
          if (value) params.set(name, value);
        }
        const search = params.toString();
        setQuery(search);
        setPage(EMPTY);
        void load(search);
      }}>
        {filters.map(([name, label]) => (
          <Form.Item key={name} name={name} label={label} htmlFor={'user-filter-' + name}>
            <Input id={'user-filter-' + name} type={name === 'from' || name === 'to' ? 'date' : 'text'} />
          </Form.Item>
        ))}
        <Button type="primary" htmlType="submit" loading={loading}>搜索</Button>
      </Form>
      <p ref={status} tabIndex={-1} role="status">{notice}</p>
      {message && <Alert role="alert" type="error" message={message} />}
      {pendingChange && <Alert type="warning" message="有一笔用户操作待确认" action={
        <Button onClick={() => void save(pendingChange.change)} loading={saving}>以原内容重试</Button>
      } />}
      <List rowKey="id" loading={loading} dataSource={page.items} locale={{ emptyText: '查无用户' }} renderItem={(user) => (
        <List.Item>
          <Space direction="vertical">
            <Typography.Text strong>{user.account} · {user.profile?.nickname ?? '未设置昵称'}</Typography.Text>
            <Typography.Text type="secondary">{user.id} · {user.role === 'admin' ? '管理员' : '普通用户'} · {user.enabled ? '已启用' : '已停用'} · {user.online ? '在线' : '离线'}</Typography.Text>
            <Typography.Text type="secondary">注册于 {new Date(user.createdAt).toLocaleString()}</Typography.Text>
            <Space wrap>
              <Button onClick={() => void open(user, 'audit')}>操作记录</Button>
              {user.role === 'user' && <>
                <Button disabled={saving || pendingChange !== undefined} onClick={() => void open(user, 'profile')}>编辑资料</Button>
                <Button danger={user.enabled} disabled={saving || pendingChange !== undefined} onClick={() => void open(user, 'status')}>{user.enabled ? '停用账号' : '启用账号'}</Button>
              </>}
            </Space>
          </Space>
        </List.Item>
      )} />
      {page.nextBefore !== null && <Button loading={loading} onClick={() => void load(query, page.nextBefore ?? undefined)}>加载更多</Button>}
      <Modal open={editor !== null} title={editor?.user.account} destroyOnHidden footer={null} closable={!saving} keyboard={!saving}
        onCancel={() => { if (!saving) { sequences.current.details++; setEditor(null); } }}>
        {dialogError && <Alert role="alert" type="error" message={dialogError} />}
        {editor?.kind === 'audit' && (audit === null ? (!dialogError && <p role="status">加载中…</p>) : <>
          <List dataSource={audit.items} rowKey="id" locale={{ emptyText: '没有操作记录' }} renderItem={(entry) =>
            <List.Item><Descriptions column={1} items={[
              { key: 'action', label: '操作', children: entry.operation },
              { key: 'actor', label: '操作者', children: actorLabel(entry) },
              { key: 'date', label: '时间', children: new Date(entry.createdAt).toLocaleString() },
              { key: 'change', label: '结果', children: entry.enabled === null ? (entry.changedFields ?? '—') : entry.enabled ? '已启用' : '已停用' },
              { key: 'announcement', label: '关联公告', children: entry.announcementId ?? '—' },
            ]} /></List.Item>} />
          {audit.nextBefore !== null && <Button loading={auditMore} disabled={saving} onClick={() => void loadMoreAudit(editor.user)}>加载更多记录</Button>}
        </>)}
        {editor?.kind === 'status' && <>
          <p>确认{editor.user.enabled ? '停用' : '启用'}此账号？</p>
          <Button type="primary" danger={editor.user.enabled} loading={saving} onClick={() => void save({
            kind: 'status', id: editor.user.id, body: { enabled: !editor.user.enabled, version: editor.user.securityVersion },
          })}>确认</Button>
        </>}
        {editor?.kind === 'profile' && <Form layout="vertical" disabled={saving} initialValues={{
          nickname: profile?.nickname ?? '', school: profile?.school ?? '', grade: profile?.grade ?? '',
        }} onFinish={(values: { nickname: string; school: string; grade: string }) => {
          const body: Extract<UserChange, { kind: 'profile' }>['body'] = { version: profile?.version ?? 0 };
          if (values.nickname.trim() !== (profile?.nickname ?? '')) {
            if (!values.nickname.trim()) { setDialogError('昵称不能为空。'); return; }
            body.nickname = values.nickname.trim();
          }
          if (values.school.trim() !== (profile?.school ?? '')) body.school = values.school.trim() || null;
          if (values.grade.trim() !== (profile?.grade ?? '')) body.grade = values.grade.trim() || null;
          if (Object.keys(body).length === 1) { setDialogError('资料没有变更。'); return; }
          void save({ kind: 'profile', id: editor.user.id, body });
        }}>
          <Form.Item name="nickname" label="昵称" htmlFor="edit-nickname"><Input id="edit-nickname" maxLength={20} /></Form.Item>
          <Form.Item name="school" label="学校" htmlFor="edit-school"><Input id="edit-school" /></Form.Item>
          <Form.Item name="grade" label="年级" htmlFor="edit-grade"><Input id="edit-grade" /></Form.Item>
          <Button type="primary" htmlType="submit" loading={saving}>保存</Button>
        </Form>}
      </Modal>
    </section>
  );
}
