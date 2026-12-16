import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  auditPage?: (before: string | null) => Response | Promise<Response>;
} = {}) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url.startsWith(`/admin/users/${TARGET_ID}/audit`)) {
      const before = new URL(url, 'http://fixture').searchParams.get('before');
      if (options.auditPage) return options.auditPage(before);
      return jsonResponse({ data: { items: [], nextBefore: null } });
    }
    if (url.startsWith('/admin/users')) {
      return jsonResponse({ data: { items: [student], nextBefore: null } });
    }
    throw new Error(`未预期请求：${method} ${url}`);
  };
  const session: AdminSession = {
    id: 1,
    userId: ADMIN_ID,
    account: 'admin_one',
    nickname: null,
    initialHistory: { items: [], nextBefore: null },
    endpoints: createEndpoints(new ApiClient({ fetchImpl })),
    isCurrent: () => true,
    signOut: vi.fn(),
  };
  render(<UsersPanel session={session} pending={new Map<string, PendingUserChange>()} />);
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
      expect(calls.some((call) => call.url === '/admin/users?from=2026-12-10&to=2026-12-10')).toBe(true);
    });
    expect(await screen.findByText('student · 未设置昵称')).toBeInTheDocument();
  });

  it('操作记录首屏带游标时显示加载更多，点击后按游标追加下一页', async () => {
    const firstPage = {
      items: [auditEntry({ id: '1'.repeat(32), operation: 'status' })],
      nextBefore: '2'.repeat(32),
    };
    const secondPage = {
      items: [auditEntry({
        id: '2'.repeat(32), actorId: 'd'.repeat(32), actorAccount: 'admin_three',
        actorNickname: null, operation: 'profile', changedFields: 'nickname',
      })],
      nextBefore: null,
    };
    const { calls, user } = setup({
      auditPage: (before) => jsonResponse({ data: before === null ? firstPage : secondPage }),
    });
    const dialog = await openAudit(user);

    expect(await within(dialog).findByText('admin_two（管理员二）')).toBeInTheDocument();
    expect(within(dialog).queryByText(ADMIN2_ID)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /加载更多记录/ }));

    expect(await within(dialog).findByText('admin_three')).toBeInTheDocument();
    expect(within(dialog).getByText('admin_two（管理员二）')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /加载更多记录/ })).not.toBeInTheDocument();
    expect(calls.some((call) => call.url === `/admin/users/${TARGET_ID}/audit`)).toBe(true);
    expect(calls.some((call) => call.url ===
      `/admin/users/${TARGET_ID}/audit?before=${'2'.repeat(32)}`)).toBe(true);
  });

  it('操作者账号不可用时回退显示不可变用户 ID', async () => {
    const missingActor = 'e'.repeat(32);
    const { user } = setup({
      auditPage: () => jsonResponse({
        data: {
          items: [auditEntry({ actorId: missingActor, actorAccount: null, actorNickname: null })],
          nextBefore: null,
        },
      }),
    });
    const dialog = await openAudit(user);

    expect(await within(dialog).findByText(missingActor)).toBeInTheDocument();
  });

  it('加载更多失败时显示错误且保留已有记录，可再次重试', async () => {
    let attempts = 0;
    const { user } = setup({
      auditPage: (before) => {
        if (before === null) {
          return jsonResponse({
            data: {
              items: [auditEntry({ id: '1'.repeat(32) })],
              nextBefore: '2'.repeat(32),
            },
          });
        }
        attempts += 1;
        return jsonResponse({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, 503);
      },
    });
    const dialog = await openAudit(user);
    expect(await within(dialog).findByText('admin_two（管理员二）')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /加载更多记录/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('服务暂时不可用');
    expect(within(dialog).getByText('admin_two（管理员二）')).toBeInTheDocument();
    const retry = within(dialog).getByRole('button', { name: /加载更多记录/ });
    expect(retry).toBeEnabled();
    await user.click(retry);
    await waitFor(() => expect(attempts).toBe(2));
  });
});
