import { ConfigProvider } from 'antd';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { createEndpoints } from '../../src/api/endpoints';
import type { AuditEntry, PendingUserChange } from '../../src/api/users';
import { UsersPanel } from '../../src/components/UsersPanel';
import type { AdminSession } from '../../src/session/useSession';

const ADMIN_ID = 'a'.repeat(32);
const TARGET_ID = 'b'.repeat(32);
const ADMIN2_ID = 'c'.repeat(32);

const student = {
  id: TARGET_ID,
  account: 'student',
  role: 'user',
  enabled: true,
  online: false,
  securityVersion: 0,
  createdAt: '2026-12-10T08:00:00.000Z',
  profile: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function auditEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: '1'.repeat(32),
    actorId: ADMIN2_ID,
    actorAccount: 'admin_two',
    actorNickname: '管理员二',
    operation: 'status',
    changedFields: null,
    enabled: false,
    announcementId: null,
    createdAt: '2026-12-10T09:00:00.000Z',
    ...overrides,
  };
}

function setup(options: {
  disableMotion?: boolean;
  usersPage?: (query: URLSearchParams) => Response | Promise<Response>;
  auditPage?: (page: string | null) => Response | Promise<Response>;
} = {}) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url.startsWith(`/admin/users/${TARGET_ID}/audit`)) {
      const page = new URL(url, 'http://fixture').searchParams.get('page');
      if (options.auditPage) return options.auditPage(page);
      return jsonResponse({ data: { items: [], page: 1, total: 0 } });
    }
    if (url.startsWith('/admin/users')) {
      if (options.usersPage) return options.usersPage(new URL(url, 'http://fixture').searchParams);
      return jsonResponse({ data: { items: [student], page: 1, total: 1 } });
    }
    throw new Error(`未预期请求：${method} ${url}`);
  };
  const session: AdminSession = {
    id: 1,
    userId: ADMIN_ID,
    account: 'admin_one',
    nickname: null,
    initialHistory: { items: [], page: 1, total: 0 },
    endpoints: createEndpoints(new ApiClient({ fetchImpl })),
    isCurrent: () => true,
    signOut: vi.fn(),
  };
  const panel = <UsersPanel session={session} pending={new Map<string, PendingUserChange>()} />;
  // jsdom 不会发出 Modal 的动画完成事件，连续关闭重开时让弹窗立即卸载。
  render(options.disableMotion ? <ConfigProvider theme={{ token: { motion: false } }}>{panel}</ConfigProvider> : panel);
  return { calls, user: userEvent.setup() };
}

async function openAudit(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByText('student · 未设置昵称');
  await user.click(screen.getByRole('button', { name: /操作记录/ }));
  return screen.findByRole('dialog');
}

describe('UsersPanel 验收缺陷修复', () => {
  it('截止日标签标明含当天，同日日期区间原样提交查询', async () => {
    const { calls, user } = setup();
    await screen.findByText('student · 未设置昵称');

    const from = screen.getByLabelText('注册起日');
    const to = screen.getByLabelText('注册截止日（含）');
    expect(to).toHaveAttribute('type', 'date');
    fireEvent.change(from, { target: { value: '2026-12-10' } });
    fireEvent.change(to, { target: { value: '2026-12-10' } });
    await user.click(screen.getByRole('button', { name: /搜\s*索/ }));

    await waitFor(() => {
      expect(calls.some((call) => call.url === '/admin/users?from=2026-12-10&to=2026-12-10&page=1')).toBe(true);
    });
    expect(await screen.findByText('student · 未设置昵称')).toBeInTheDocument();
  });

  it('用户筛选回到第一页，保留筛选翻页，20 条和空结果都隐藏分页', async () => {
    const { calls, user } = setup({
      usersPage: query => {
        const page = Number(query.get('page'));
        const prefix = query.get('account');
        const total = prefix === 'none' ? 0 : prefix === 'small' ? 20 : prefix === 'student' ? 21 : 43;
        const items = Array.from({ length: Math.min(20, total - (page - 1) * 20) }, (_, i) => {
          const id = (page - 1) * 20 + i + 1;
          return { ...student, id: String(id), account: 'student_' + id };
        });
        return jsonResponse({ data: { items, page, total } });
      },
    });
    const filter = async (account: string, total: number) => {
      fireEvent.change(screen.getByLabelText('账号前缀'), { target: { value: account } });
      await user.click(screen.getByRole('button', { name: /搜\s*索/ }));
      expect(await screen.findByText('共' + total + '条')).toBeInTheDocument();
      expect(calls.at(-1)?.url).toBe('/admin/users?account=' + account + '&page=1');
    };
    const navigation = () => within(screen.getByRole('navigation', { name: '用户列表分页' }));
    expect(await screen.findByText('共43条')).toBeInTheDocument();
    await user.click(navigation().getByRole('button', { name: '第3页' }));
    expect(await screen.findByText('student_43 · 未设置昵称')).toBeInTheDocument();
    expect(screen.queryByText('student_1 · 未设置昵称')).not.toBeInTheDocument();
    await filter('student', 21);
    await user.click(navigation().getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('student_21 · 未设置昵称')).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe('/admin/users?account=student&page=2');
    await user.click(navigation().getByRole('button', { name: '上一页' }));
    expect(await screen.findByText('student_1 · 未设置昵称')).toBeInTheDocument();
    await filter('small', 20);
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    await filter('none', 0);
    expect(screen.getByText('查无用户')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('用户列表请求失败时不显示虚假的零条', async () => {
    setup({ usersPage: () => jsonResponse({ error: { message: '服务暂时不可用', code: 'SERVICE_UNAVAILABLE' } }, 503) });
    expect(await screen.findByRole('alert')).toHaveTextContent('服务暂时不可用');
    expect(screen.queryByText('共0条')).not.toBeInTheDocument();
    expect(screen.queryByText('查无用户')).not.toBeInTheDocument();
  });

  it('用户操作记录按页码切换，末页只显示当前记录', async () => {
    const firstPage = {
      items: [auditEntry({ id: '1'.repeat(32), operation: 'status' })],
      page: 1, total: 21,
    };
    const secondPage = {
      items: [auditEntry({
        id: '2'.repeat(32), actorId: 'd'.repeat(32), actorAccount: 'admin_three',
        actorNickname: null, operation: 'profile', changedFields: 'nickname',
      })],
      page: 2, total: 21,
    };
    const { calls, user } = setup({
      auditPage: (page) => jsonResponse({ data: page === '1' ? firstPage : secondPage }),
    });
    const dialog = await openAudit(user);

    expect(await within(dialog).findByText('admin_two（管理员二）')).toBeInTheDocument();
    expect(within(dialog).queryByText(ADMIN2_ID)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /下一页/ }));

    expect(await within(dialog).findByText('admin_three')).toBeInTheDocument();
    expect(within(dialog).queryByText('admin_two（管理员二）')).not.toBeInTheDocument();
    expect(within(dialog).getByText('共21条')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /下一页/ })).toHaveAttribute('aria-disabled', 'true');
    expect(calls.some((call) => call.url === `/admin/users/${TARGET_ID}/audit?page=1`)).toBe(true);
    expect(calls.some((call) => call.url ===
      `/admin/users/${TARGET_ID}/audit?page=2`)).toBe(true);
  });

  it('关闭后重开操作记录，迟到的上一请求不能替换当前记录和总数', async () => {
    let resolveOld!: (result: Response) => void;
    const old = new Promise<Response>(resolve => { resolveOld = resolve; });
    let calls = 0;
    const { user } = setup({
      disableMotion: true,
      auditPage: () => calls++ === 0 ? old : jsonResponse({ data: { page: 1, total: 0, items: [] } }),
    });
    const first = await openAudit(user);
    await user.click(within(first).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const dialog = await openAudit(user);
    expect(await within(dialog).findByText('共0条')).toBeInTheDocument();
    await act(async () => {
      resolveOld(jsonResponse({ data: { page: 1, total: 21, items: [auditEntry()] } }));
      await old;
    });
    expect(within(dialog).getByText('共0条')).toBeInTheDocument();
    expect(within(dialog).queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('操作者账号不可用时回退显示不可变用户 ID', async () => {
    const missingActor = 'e'.repeat(32);
    const { user } = setup({
      auditPage: () => jsonResponse({
        data: {
          items: [auditEntry({ actorId: missingActor, actorAccount: null, actorNickname: null })],
          page: 1, total: 1,
        },
      }),
    });
    const dialog = await openAudit(user);

    expect(await within(dialog).findByText(missingActor)).toBeInTheDocument();
  });

  it('翻页失败时显示错误且保留已有记录，可再次重试', async () => {
    let attempts = 0;
    const { user } = setup({
      auditPage: (page) => {
        if (page === '1') {
          return jsonResponse({
            data: {
              items: [auditEntry({ id: '1'.repeat(32) })],
              page: 1, total: 21,
            },
          });
        }
        attempts += 1;
        return jsonResponse({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, 503);
      },
    });
    const dialog = await openAudit(user);
    expect(await within(dialog).findByText('admin_two（管理员二）')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /下一页/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('服务暂时不可用');
    expect(within(dialog).getByText('admin_two（管理员二）')).toBeInTheDocument();
    const retry = within(dialog).getByRole('button', { name: /下一页/ });
    expect(retry).toBeEnabled();
    await user.click(retry);
    await waitFor(() => expect(attempts).toBe(2));
  });
});
