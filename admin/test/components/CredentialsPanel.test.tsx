import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CredentialsPanel } from '../../src/components/CredentialsPanel';
import { ApiClient } from '../../src/api/client';
import { createEndpoints } from '../../src/api/endpoints';
import type { CredentialAudit, CredentialChange, CredentialPool, CredentialReceipt, PendingCredentialChange } from '../../src/api/credentials';
import type { AdminSession } from '../../src/session/useSession';

const pool: CredentialPool = { environment: 'test', model: 'deepseek-v4.1-flash-1017', revision: 0, paused: false, enabledCount: 0, items: [] };
const receipt = (change: CredentialChange, key: string, state: CredentialReceipt['state'] = 'applied'): CredentialReceipt => ({
  operationKey: key, actorId: 'admin-a', action: change.action, slot: 'slot' in change ? change.slot : 1,
  state, reason: null, revision: 1, createdAt: '2026-11-30T00:00:00Z', finishedAt: '2026-11-30T00:00:01Z',
});

function setup(options: { pool?: CredentialPool; mutate?: (change: CredentialChange, key: string) => Promise<CredentialReceipt>;
  query?: () => Promise<CredentialReceipt | null>; audit?: (page: string | null) => Promise<CredentialAudit>; status?: number } = {}, pending = new Map<string, PendingCredentialChange>()) {
  const calls: Array<{ url: string; change?: CredentialChange; key: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input), key = new Headers(init?.headers).get('Idempotency-Key');
    const change = init?.body ? JSON.parse(String(init.body)) as CredentialChange : undefined;
    calls.push({ url, key, ...(change && { change }) });
    if (options.status) return Response.json({ error: { code: 'ADMIN_REQUIRED', message: '需要管理员权限' } }, { status: options.status });
    const data = change ? await (options.mutate?.(change, key!) ?? receipt(change, key!)) :
      url.includes('/operations/') ? await (options.query?.() ?? null) :
        url.includes('/audit') ? await (options.audit?.(new URL(url, 'http://fixture').searchParams.get('page')) ?? { items: [], page: 1, total: 0 }) : options.pool ?? pool;
    return Response.json({ data });
  };
  const signOut = vi.fn();
  const session: AdminSession = { id: 1, userId: 'admin-a', account: 'admin_a', nickname: null,
    initialHistory: { items: [], page: 1, total: 0 },
    endpoints: createEndpoints(new ApiClient({ fetchImpl })), isCurrent: () => true, signOut };
  const view = render(<CredentialsPanel session={session} pending={pending} />);
  return { ...view, calls, pending, session, signOut, user: userEvent.setup() };
}

async function add(user: ReturnType<typeof userEvent.setup>, secret = 'fixture-candidate-secret') {
  await screen.findByText('托管池为空，小禾暂不可用。请添加有效密钥。');
  await user.click(screen.getByRole('button', { name: '添加密钥' }));
  await user.type(screen.getByLabelText('候选密钥'), secret);
  await user.click(screen.getByRole('button', { name: '验证并添加' }));
}

describe('托管密钥管理页面', () => {
  it('旧上游槽位提供替换操作，且不允许直接重新启用', async () => {
    const { user } = setup({ pool: { ...pool, items: [{ slot: 1, version: 'pool-1:1', enabled: false,
      verifiedAt: '2026-11-30T00:00:00Z', requiresReplacement: true }] } });
    const replace = await screen.findByRole('button', { name: '替换槽位 1' });
    expect(screen.getByText('需替换为华为云密钥')).toBeVisible();
    expect(screen.queryByRole('button', { name: '验证并启用槽位 1' })).not.toBeInTheDocument();
    await user.click(replace);
    const dialog = await screen.findByRole('dialog', { name: '替换槽位 1' });
    expect(within(dialog).getByLabelText('候选密钥')).toBeEnabled();
  });

  it('呈现空池，验证添加使用幂等键，成功后清除秘密输入', async () => {
    const { user, calls, pending } = setup();
    await add(user);
    await screen.findByText('密钥配置已生效。');
    expect(pending.size).toBe(0);
    await user.click(screen.getByRole('button', { name: '添加密钥' }));
    expect(screen.getByLabelText('候选密钥')).toHaveValue('');
    const sent = calls.find(call => call.change);
    expect(sent?.change).toEqual({ action: 'add', revision: 0, key: 'fixture-candidate-secret' });
    expect(sent?.key).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    expect(screen.queryByText('fixture-candidate-secret')).not.toBeInTheDocument();
  });

  it('响应丢失后先查询原操作，已有结果时不重复提交', async () => {
    let saved: CredentialReceipt | null = null;
    const { user, calls, pending } = setup({ mutate: async (change, key) => { saved = receipt(change, key); throw new TypeError('offline'); },
      query: async () => saved });
    await add(user);
    expect(await screen.findByText('操作结果未确认。请核对原操作，确认前保留原键和原内容。')).toBeInTheDocument();
    expect(screen.getByLabelText('候选密钥')).toHaveValue('fixture-candidate-secret');
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '核对原操作' }));
    await screen.findByText('密钥配置已生效。');
    expect(calls.filter(call => call.change)).toHaveLength(1);
    expect(pending.size).toBe(0);
  });

  it('查询确认原操作不存在时原键原载荷重试，验证中保持待确认', async () => {
    let attempts = 0;
    const { user, calls, pending } = setup({ query: async () => null, mutate: async (change, key) => {
      if (++attempts === 1) throw new TypeError('offline');
      return receipt(change, key, 'validating');
    } });
    await add(user);
    await screen.findByText('操作结果未确认。请核对原操作，确认前保留原键和原内容。');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '核对原操作' }));
    await screen.findByText('原操作仍在验证，请稍后核对，不会重复发送。');
    const writes = calls.filter(call => call.change);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual(writes[1]);
    expect(pending.size).toBe(1);
  });

  it('普通账号会话失效后退出，不把另一个管理员待确认秘密恢复到页面', async () => {
    const pending = new Map<string, PendingCredentialChange>([['admin-b', { key: 'b'.repeat(32),
      change: { action: 'add', revision: 0, key: 'other-admin-secret' }, inFlight: false }]]);
    const { signOut } = setup({ status: 403 }, pending);
    await waitFor(() => expect(signOut).toHaveBeenCalledWith('登录状态已失效，请重新登录'));
    expect(screen.queryByText('有一笔密钥操作待确认')).not.toBeInTheDocument();
    expect(screen.queryByText('other-admin-secret')).not.toBeInTheDocument();
  });

  it('同页重新登录可核对本管理员原操作，未知结果停止自动重试', async () => {
    const change: CredentialChange = { action: 'add', revision: 0, key: 'fixture-pending-secret' };
    const pending = new Map<string, PendingCredentialChange>([['admin-a', { key: 'a'.repeat(32), change, inFlight: false }]]);
    const { user, calls } = setup({ query: async () => ({ ...receipt(change, 'a'.repeat(32), 'unknown'), reason: 'outcome_unknown' }) }, pending);
    await screen.findByText('有一笔密钥操作待确认');
    await user.click(screen.getByRole('button', { name: '核对原操作' }));
    await screen.findByText('验证结果未知，请核对当前配置和操作记录；不会自动重新调用模型。');
    expect(calls.filter(call => call.change)).toHaveLength(0);
    expect(pending.size).toBe(0);
  });

  it('配置冲突在刷新后仍在当前弹窗可见，允许核对后重新操作', async () => {
    const { user, pending } = setup({ mutate: async () => {
      const { ApiError } = await import('../../src/api/client');
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '密钥池配置已变更，请刷新并核对原操作');
    } });
    await add(user);
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('密钥池配置已变更，请刷新并核对原操作');
    expect(pending.size).toBe(0);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '验证并添加' })).toBeEnabled());
    expect(within(dialog).getByRole('alert')).toHaveTextContent('密钥池配置已变更');
  });

  it('密钥槽位超过 20 条在本地分页，保留启用数且不重复请求配置', async () => {
    const items = Array.from({ length: 21 }, (_, i) => ({
      slot: i + 1, enabled: i === 0, version: 'v1', verifiedAt: '2026-12-01T00:00:00Z',
    }));
    const { user, calls } = setup({ pool: { ...pool, enabledCount: 1, items } });
    expect(await screen.findByText('共21条')).toBeInTheDocument();
    expect(screen.getByText('槽位 20')).toBeInTheDocument();
    expect(screen.queryByText('槽位 21')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '第2页' }));
    expect(await screen.findByText('槽位 21')).toBeInTheDocument();
    expect(screen.queryByText('槽位 1')).not.toBeInTheDocument();
    expect(screen.getByText('已启用密钥')).toBeInTheDocument();
    expect(calls.filter(call => call.url === '/admin/ai-credentials')).toHaveLength(1);
  });

  it('连续点击审计分页只发送一个请求且不重复追加记录', async () => {
    const change: CredentialChange = { action: 'add', revision: 0, key: 'fixture-private-key' };
    let release!: (value: CredentialAudit) => void;
    const next = new Promise<CredentialAudit>(resolve => { release = resolve; });
    let reads = 0;
    const { user } = setup({ audit: async page => {
      if (page === '1') return { items: [receipt(change, 'a'.repeat(32))], page: 1, total: 21 };
      reads++; return next;
    } });
    const button = await screen.findByRole('button', { name: '下一页' });
    await user.dblClick(button);
    expect(reads).toBe(1);
    release({ items: [receipt(change, 'b'.repeat(32))], page: 2, total: 21 });
    await waitFor(() => expect(screen.getByRole('button', { name: '第2页' })).toHaveAttribute('aria-current', 'page'));
    expect(screen.getAllByText('添加密钥 · 已生效 · 配置 v1')).toHaveLength(1);
  });
});
