import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { AdminApp } from '../../src/components/AdminApp';

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status });
}

const buttons = {
  login: /登\s*录/,
  logout: /退出登录/,
  publish: /发布公告/,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const user = userEvent.setup({ delay: null });
  const pending = deferred<Response>();
  const publishStarted = deferred<void>();
  const revoked: (string | null)[] = [];
  const publishKeys: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const token = new Headers(init?.headers).get('authorization');
    if (url === '/auth/login') {
      const { account } = JSON.parse(String(init?.body)) as { account: string };
      return response({ token: account });
    }
    if (url === '/auth/me') {
      return response({ userId: token?.slice(7), account: token?.slice(7), nickname: null });
    }
    if (url === '/auth/logout') {
      revoked.push(token);
      return response({ loggedOut: true });
    }
    if (url === '/admin/announcements' && init?.method === 'POST') {
      publishKeys.push(new Headers(init.headers).get('idempotency-key'));
      publishStarted.resolve();
      return publishKeys.length === 1 ? pending.promise : response({ id: 'receipt-for-a' }, 201);
    }
    if (url === '/admin/announcements?page=1') return response({ items: [], page: 1, total: 0 });
    throw new Error(`Unexpected route ${String(url)}`);
  };
  render(<AdminApp fetchImpl={fetchImpl} />);

  return {
    pending,
    publishStarted,
    revoked,
    publishKeys,
    async signIn(account: string) {
      await user.type(await screen.findByLabelText('账号'), account);
      await user.type(screen.getByLabelText('密码'), 'fake-password');
      await user.click(screen.getByRole('button', { name: buttons.login }));
      await screen.findByText(`管理员 ${account}`);
    },
    async signOut() {
      await user.click(screen.getByRole('button', { name: buttons.logout }));
    },
    async fillDraft(title = 'Draft A', body = 'Unpublished text A') {
      await user.type(screen.getByLabelText('标题'), title);
      await user.type(screen.getByLabelText('正文'), body);
    },
    async publish() {
      await user.click(screen.getByRole('button', { name: buttons.publish }));
    },
  };
}

it('管理员 B 登录后看不到 A 尚未提交的草稿', { timeout: 15000 }, async () => {
  const form = setup();
  await form.signIn('admin_a');
  await form.fillDraft();
  await form.signOut();
  await form.signIn('admin_b');

  expect(screen.getByLabelText('标题')).toHaveValue('');
  expect(screen.getByLabelText('正文')).toHaveValue('');
});

it('会话 A 的延迟 401 不撤销正在使用的会话 B', { timeout: 15000 }, async () => {
  const form = setup();
  await form.signIn('admin_a');
  await form.fillDraft();
  await form.publish();
  await form.publishStarted.promise;
  await form.signOut();
  await form.signIn('admin_b');

  await act(async () => {
    form.pending.resolve(response({ code: 'AUTHENTICATION_FAILED', message: 'Expired A' }, 401));
  });

  expect(form.revoked).toEqual(['Bearer admin_a']);
  expect(screen.getByText('管理员 admin_b')).toBeInTheDocument();
});

it('会话 B 的表单可用，且不显示 A 迟到的发布回执', { timeout: 15000 }, async () => {
  const form = setup();
  await form.signIn('admin_a');
  await form.fillDraft();
  await form.publish();
  await form.publishStarted.promise;
  await form.signOut();
  await form.signIn('admin_b');

  const title = screen.getByLabelText<HTMLInputElement>('标题');
  const body = screen.getByLabelText<HTMLTextAreaElement>('正文');
  expect(title).toBeEnabled();
  expect(body).toBeEnabled();

  await act(async () => {
    form.pending.resolve(response({ id: 'receipt-for-a' }, 201));
  });

  expect(screen.queryByText(/receipt-for-a/)).not.toBeInTheDocument();
});

it('同一管理员重新登录恢复原稿，旧请求结束后仍用原键重试', { timeout: 15000 }, async () => {
  const form = setup();
  await form.signIn('admin_a');
  await form.fillDraft();
  await form.publish();
  await form.publishStarted.promise;
  await form.signOut();
  await form.signIn('admin_a');

  await act(async () => {
    form.pending.resolve(response({ id: 'receipt-for-a' }, 201));
  });
  expect(screen.queryByText(/receipt-for-a/)).not.toBeInTheDocument();
  expect(screen.getByLabelText('标题')).toHaveValue('Draft A');
  expect(screen.getByLabelText('正文')).toHaveValue('Unpublished text A');

  await form.publish();
  expect(await screen.findByText(/receipt-for-a/)).toBeInTheDocument();
  expect(form.publishKeys).toEqual([expect.stringMatching(/^[\w-]{22,128}$/), form.publishKeys[0]]);
});
