import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AdminApp } from '../../src/components/AdminApp';

const ADMIN_ID = 'a'.repeat(32);
const ADMIN_ACCOUNT = 'admin_root';
const ADMIN_TOKEN = 't'.repeat(43);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

interface BackendOptions {
  /** 登录是否成功；false 时返回 401。 */
  loginOk?: boolean;
  users?: (call: Call) => Response;
  credentials?: (call: Call) => Response;
  backupExport?: (call: Call) => Response;
  /**
   * 普通账号：`/auth/me` 仍返回 200（真实后端就是这样），
   * 但管理接口返回 403 / ADMIN_REQUIRED。
   */
  admin?: boolean;
  historyPages?: Array<{ items: unknown[]; page: number; total: number }>;
  publish?: (call: Call) => Response | Promise<Response>;
}

function backend(options: BackendOptions = {}) {
  const calls: Call[] = [];
  const pages = options.historyPages ?? [{ items: [], page: 1, total: 0 }];
  const isAdmin = options.admin !== false;
  let pageIndex = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const call: Call = {
      url,
      method,
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);

    if (url.endsWith('/auth/login')) {
      return options.loginOk === false
        ? jsonResponse({ error: { code: 'AUTHENTICATION_FAILED', message: '账号或密码不正确' } }, 401)
        : jsonResponse({ data: { token: ADMIN_TOKEN, expiresAt: '2026-11-24T00:00:00.000Z' } });
    }
    if (url.endsWith('/auth/me')) {
      return jsonResponse({ data: { userId: ADMIN_ID, account: ADMIN_ACCOUNT, nickname: null } });
    }
    if (url.endsWith('/auth/logout')) return jsonResponse({ data: { loggedOut: true } });

    // 管理接口：普通账号一律 403，与真实后端的 requireAdmin 一致。
    if (url.includes('/admin/announcements') && !isAdmin) {
      return jsonResponse({ error: { code: 'ADMIN_REQUIRED', message: '需要管理员权限' } }, 403);
    }
    if (url.includes('/admin/announcements') && method === 'GET') {
      const page = pages[Math.min(pageIndex, pages.length - 1)]!;
      pageIndex += 1;
      return jsonResponse({ data: page });
    }
    if (url.endsWith('/admin/announcements') && method === 'POST') {
      if (options.publish) return options.publish(call);
      return jsonResponse(
        {
          data: {
            id: 'r'.repeat(32),
            title: (call.body as { title: string }).title,
            body: (call.body as { body: string }).body,
            publishedAt: '2026-11-23T00:00:00.000Z',
            publisherId: ADMIN_ID,
            targetId: null,
            targetAccount: null,
          },
        },
        201,
      );
    }
    if (url.includes('/admin/users') && options.users) return options.users(call);
    if (url.includes('/admin/ai-credentials') && options.credentials) return options.credentials(call);
    if (
      (url.includes('/admin/backup-export/') ||
        url.includes('/admin/backups') ||
        url.includes('/admin/account-exports')) &&
      options.backupExport
    ) {
      return options.backupExport(call);
    }
    throw new Error(`未预期的请求：${method} ${url}`);
  };
  return { calls, fetchImpl };
}

async function signIn(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('账号'), 'admin_a');
  await user.type(screen.getByLabelText('密码'), 'fixture-password');
  await user.click(screen.getByRole('button', { name: buttonName('登录') }));
}

/**
 * 按可见文案定位按钮。
 *
 * 两处 antd 细节需要放宽匹配：
 * - 两个中文字符之间会插入空格（「登录」渲染为「登 录」）；
 * - loading 状态下图标带 aria-label="loading"，可访问名变成「loading 刷新」。
 * 因此用「含该文案」而非精确匹配，避免测试绑定到 antd 的排版与动效细节。
 */
function buttonName(label: string): RegExp {
  return new RegExp(label.split('').join('\\s*'));
}

describe('AdminApp 登录', () => {
  it('登录成功后进入公告管理界面', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);

    await signIn(user);

    expect(await screen.findByRole('heading', { name: /公告管理/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: buttonName('退出登录') })).toBeInTheDocument();
    // J-06：页头展示可读的管理员账号，不再暴露 32 位用户 ID。
    expect(screen.getByText('管理员 admin_root')).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(ADMIN_ID))).not.toBeInTheDocument();
    // J-07：进入管理台后标题为当前页名称。
    expect(document.title).toBe('公告管理 · 青禾记账');
  });

  it('切换导航时页面标题同步变化（含备份与导出）', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({
      users: () => jsonResponse({ data: { items: [], page: 1, total: 0 } }),
      credentials: (call) => jsonResponse({
        data: call.url.includes('/audit')
          ? { items: [], page: 1, total: 0 }
          : { environment: 'test', model: 'fixture', revision: 0, paused: false, enabledCount: 0, items: [] },
      }),
      backupExport: (call) => jsonResponse({
        data: call.url.endsWith('/capabilities')
          ? {
            permissions: { backupRead: true, backupTrigger: true, accountExport: true },
            backupWorkerAvailable: true,
            accountExportAvailable: true,
          }
          : { items: [], page: 1, total: 0 },
      }),
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });
    expect(document.title).toBe('公告管理 · 青禾记账');

    await user.click(screen.getByRole('menuitem', { name: '用户管理' }));
    await waitFor(() => expect(document.title).toBe('用户管理 · 青禾记账'));
    await user.click(screen.getByRole('menuitem', { name: '小禾密钥管理' }));
    await waitFor(() => expect(document.title).toBe('小禾密钥管理 · 青禾记账'));
    await user.click(screen.getByRole('menuitem', { name: '备份与导出' }));
    await waitFor(() => expect(document.title).toBe('备份与导出 · 青禾记账'));
    await user.click(screen.getByRole('menuitem', { name: '公告管理' }));
    await waitFor(() => expect(document.title).toBe('公告管理 · 青禾记账'));
  });

  it('退出登录后标题恢复通用管理后台标题', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByText('暂无发布记录');
    await user.click(screen.getByRole('button', { name: buttonName('退出登录') }));
    await screen.findByRole('button', { name: buttonName('登录') });
    expect(document.title).toBe('管理后台 · 青禾记账');
  });

  it('登录失败显示服务端文案且停留在登录页', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({ loginOk: false });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);

    await signIn(user);

    expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码不正确');
    expect(screen.queryByRole('button', { name: buttonName('退出登录') })).not.toBeInTheDocument();
  });

  it('普通账号被拒绝，不进入管理界面', async () => {
    // 验收标准：普通账号访问管理端入口被拒绝（403 或无权限提示）。
    // 真实后端对 /auth/me 一律 200，403 来自管理接口——登录路径必须先用
    // 管理接口确认权限，否则普通账号会先看到管理界面再被踢出。
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend({ admin: false });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);

    await signIn(user);

    expect(await screen.findByRole('alert')).toHaveTextContent('需要管理员权限');
    expect(screen.queryByRole('heading', { name: /公告管理/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: buttonName('退出登录') })).not.toBeInTheDocument();
    const logout = calls.find((call) => call.url === '/auth/logout');
    expect(logout?.headers.get('authorization')).toBe(`Bearer ${ADMIN_TOKEN}`);
  });

  it('登录请求带幂等键，令牌只用于后续请求的 Authorization 头', async () => {
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);

    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    const login = calls.find((call) => call.url.endsWith('/auth/login'))!;
    expect(login.headers.get('idempotency-key')).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    expect(login.url).not.toContain(ADMIN_TOKEN);

    const me = calls.find((call) => call.url.endsWith('/auth/me'))!;
    expect(me.headers.get('authorization')).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(me.url).not.toContain(ADMIN_TOKEN);
  });
});

describe('AdminApp 发布公告', () => {
  it('界面没有可见范围选择控件，也没有目标账号输入', async () => {
    // 验收标准：管理端不出现可见范围选择控件。
    const user = userEvent.setup();
    const { fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/可见范围/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/目标账号/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('发布请求固定 audience=all 且不含 account', async () => {
    // 验收标准：发布的公告对所有用户可见，请求体不含 account。
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    await user.type(screen.getByLabelText(/标题/), '维护通知');
    await user.type(screen.getByLabelText(/正文/), '周五 20:00 维护');
    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));

    await waitFor(() => {
      expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/admin/announcements'))).toBe(true);
    });

    const post = calls.find((call) => call.method === 'POST' && call.url.endsWith('/admin/announcements'))!;
    expect(post.body).toEqual({ audience: 'all', title: '维护通知', body: '周五 20:00 维护' });
    expect(Object.keys(post.body as object)).not.toContain('account');
    expect(post.headers.get('idempotency-key')).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
  });

  it('发布成功展示回执编号并清空表单', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    await user.type(screen.getByLabelText(/标题/), '维护通知');
    await user.type(screen.getByLabelText(/正文/), '周五维护');
    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));

    expect(await screen.findByText(/已发布/)).toBeInTheDocument();
    expect(screen.getByLabelText(/标题/)).toHaveValue('');
    expect(screen.getByLabelText(/正文/)).toHaveValue('');
  });

  it('结果未确认时保留内容并复用同一幂等键', async () => {
    const user = userEvent.setup();
    const publishKeys: string[] = [];
    let attempts = 0;
    const { fetchImpl } = backend({
      publish: (call) => {
        publishKeys.push(call.headers.get('idempotency-key') ?? '');
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, 503);
        }
        return jsonResponse(
          {
            data: {
              id: 'r'.repeat(32),
              title: '维护通知',
              body: '周五维护',
              publishedAt: '2026-11-23T00:00:00.000Z',
              publisherId: ADMIN_ID,
              targetId: null,
              targetAccount: null,
            },
          },
          201,
        );
      },
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    await user.type(screen.getByLabelText(/标题/), '维护通知');
    await user.type(screen.getByLabelText(/正文/), '周五维护');
    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));

    expect(await screen.findByText(/发布结果未确认/)).toBeInTheDocument();
    expect(screen.getByLabelText(/标题/)).toHaveValue('维护通知');

    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));
    expect(await screen.findByText(/已发布/)).toBeInTheDocument();

    expect(publishKeys).toHaveLength(2);
    expect(publishKeys[1]).toBe(publishKeys[0]);
  });

  it('空标题不发请求', async () => {
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    await user.type(screen.getByLabelText(/正文/), '只有正文');
    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));

    expect(await screen.findByText('标题和正文都不能为空')).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'POST' && call.url.endsWith('/admin/announcements'))).toHaveLength(0);
  });
});

describe('AdminApp 发布记录', () => {
  it('展示审计字段与全员标记', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({
      historyPages: [
        {
          items: [
            {
              id: 'i'.repeat(32),
              title: '系统维护',
              body: '周五 20:00 维护',
              publishedAt: '2026-11-23T00:00:00.000Z',
              publisherId: ADMIN_ID,
              targetId: null,
              targetAccount: null,
            },
          ],
          page: 1, total: 1,
        },
      ],
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);

    const item = await screen.findByRole('listitem');
    expect(within(item).getByText('系统维护')).toBeInTheDocument();
    expect(within(item).getByText('全员')).toBeInTheDocument();
    expect(within(item).getByText(/发布者/)).toHaveTextContent(ADMIN_ID);
    expect(within(item).getByText(/周五 20:00 维护/)).toBeInTheDocument();
  });

  it('空记录显示空状态', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({ historyPages: [{ items: [], page: 1, total: 0 }] });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);

    expect(await screen.findByText('暂无发布记录')).toBeInTheDocument();
  });

  it('公告翻页时请求目标页，在末页禁用下一页并替换列表', async () => {
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend({
      historyPages: [
        {
          items: [
            {
              id: 'b'.repeat(32),
              title: '第二条',
              body: '正文二',
              publishedAt: '2026-11-22T00:00:00.000Z',
              publisherId: ADMIN_ID,
              targetId: null,
              targetAccount: null,
            },
          ],
          page: 1, total: 21,
        },
        {
          items: [
            {
              id: 'c'.repeat(32),
              title: '第一条',
              body: '正文一',
              publishedAt: '2026-11-21T00:00:00.000Z',
              publisherId: ADMIN_ID,
              targetId: null,
              targetAccount: null,
            },
          ],
          page: 2, total: 21,
        },
      ],
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByText('第二条');

    await user.click(screen.getByRole('button', { name: '下一页' }));

    expect(await screen.findByText('第一条')).toBeInTheDocument();
    expect(calls.some(call => call.method === 'GET' && call.url.endsWith('/admin/announcements?page=2'))).toBe(true);
    expect(screen.queryByText('第二条')).not.toBeInTheDocument();
    expect(screen.getByText('共21条')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一页' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('记录加载失败显示错误而不是空列表', async () => {
    const user = userEvent.setup();
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/login')) {
        return jsonResponse({ data: { token: ADMIN_TOKEN, expiresAt: 'x' } });
      }
      if (url.endsWith('/auth/me')) {
        return jsonResponse({ data: { userId: ADMIN_ID, account: ADMIN_ACCOUNT, nickname: null } });
      }
      if (url.endsWith('/auth/logout')) return jsonResponse({ data: { loggedOut: true } });
      return jsonResponse({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } }, 503);
    };
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);

    expect(await screen.findByRole('alert')).toHaveTextContent('服务暂时不可用');
  });

  it('刷新按钮重新拉取首屏', async () => {
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByText('暂无发布记录');

    const before = calls.filter((call) => call.method === 'GET' && call.url.endsWith('/admin/announcements?page=1')).length;
    await user.click(screen.getByRole('button', { name: buttonName('刷新') }));

    await waitFor(() => {
      const after = calls.filter((call) => call.method === 'GET' && call.url.endsWith('/admin/announcements?page=1')).length;
      expect(after).toBe(before + 1);
    });
  });
});

describe('AdminApp 会话失效', () => {
  it('发布时 401 会退出到登录页并提示', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({
      publish: () => jsonResponse({ error: { code: 'AUTHENTICATION_FAILED', message: '身份验证失败' } }, 401),
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByRole('heading', { name: /公告管理/ });

    await user.type(screen.getByLabelText(/标题/), '维护通知');
    await user.type(screen.getByLabelText(/正文/), '周五维护');
    await user.click(screen.getByRole('button', { name: buttonName('发布公告') }));

    // 登录页的提示是 role="status"（polite）：它不是对当前输入的即时校验错误，
    // 而是「上一次会话为什么结束」的说明，抢读会打断读屏用户。
    expect(await screen.findByRole('status')).toHaveTextContent('登录状态已失效');
    expect(screen.getByRole('button', { name: buttonName('登录') })).toBeInTheDocument();
  });

  it('退出登录时向服务端撤销会话，请求携带原令牌', async () => {
    // 回归：登出必须先取出令牌再清空内存。顺序反了，/auth/logout 会是无凭据请求，
    // 服务端 401，会话留在服务端直到自然过期——令牌就不再「可撤销」。
    const user = userEvent.setup();
    const { calls, fetchImpl } = backend();
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByText('暂无发布记录');

    await user.click(screen.getByRole('button', { name: buttonName('退出登录') }));
    await screen.findByRole('button', { name: buttonName('登录') });

    const logout = calls.find((call) => call.url.endsWith('/auth/logout'));
    expect(logout).toBeDefined();
    expect(logout?.method).toBe('POST');
    expect(logout?.headers.get('authorization')).toBe(`Bearer ${ADMIN_TOKEN}`);
  });

  it('退出登录回到登录页并清空发布记录', async () => {
    const user = userEvent.setup();
    const { fetchImpl } = backend({
      historyPages: [
        {
          items: [
            {
              id: 'd'.repeat(32),
              title: '旧公告',
              body: '正文',
              publishedAt: '2026-11-23T00:00:00.000Z',
              publisherId: ADMIN_ID,
              targetId: null,
              targetAccount: null,
            },
          ],
          page: 1, total: 1,
        },
      ],
    });
    render(<AdminApp baseUrl="" fetchImpl={fetchImpl} />);
    await signIn(user);
    await screen.findByText('旧公告');

    await user.click(screen.getByRole('button', { name: buttonName('退出登录') }));

    expect(await screen.findByRole('button', { name: buttonName('登录') })).toBeInTheDocument();
    expect(screen.queryByText('旧公告')).not.toBeInTheDocument();
  });
});
describe('用户治理整合', () => {
  it('在会话内搜索，并以原请求和幂等键重试未确认的停用操作', async () => {
    const target = 'b'.repeat(32);
    let failures = 0;
    const { fetchImpl, calls } = backend({
      users: (call) => {
        if (call.method === 'PATCH') {
          if (failures++ === 0) return jsonResponse({ error: { message: '服务暂时不可用' } }, 503);
          return jsonResponse({ data: {} });
        }
        return jsonResponse({ data: { items: [{
          id: target, account: 'student', role: 'user', enabled: failures < 2, online: false,
          securityVersion: 3, createdAt: '2026-11-23T00:00:00.000Z', profile: null,
        }], page: 1, total: 1 } });
      },
    });
    const user = userEvent.setup();
    render(<AdminApp fetchImpl={fetchImpl} />);
    await signIn(user);
    await user.click(await screen.findByRole('menuitem', { name: '用户管理' }));
    await user.type(screen.getByLabelText('账号前缀'), 'stu');
    await user.click(screen.getByRole('button', { name: buttonName('搜索') }));
    await waitFor(() => expect(calls.some((call) => call.url === '/admin/users?account=stu&page=1')).toBe(true));
    await user.click(await screen.findByRole('button', { name: buttonName('停用账号') }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: buttonName('确认') }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('操作结果未确认');
    await user.click(within(dialog).getByRole('button', { name: buttonName('确认') }));
    await screen.findByText('已保存变更。');
    const writes = calls.filter((call) => call.method === 'PATCH');
    expect(writes).toHaveLength(2);
    expect(writes[0]?.url).toBe('/admin/users/' + target + '/status');
    expect(writes[0]?.body).toEqual({ version: 3, enabled: false });
    expect(writes[1]?.body).toEqual(writes[0]?.body);
    expect(writes[0]?.headers.get('Idempotency-Key')).toBeTruthy();
    expect(writes[1]?.headers.get('Idempotency-Key')).toBe(writes[0]?.headers.get('Idempotency-Key'));
  });
});

describe('备份与导出整合', () => {
  it('可在管理台切换至备份与导出页并展示受控能力与记录', async () => {
    const { fetchImpl, calls } = backend({
      backupExport: (call) => {
        if (call.url.endsWith('/admin/backup-export/capabilities')) {
          return jsonResponse({
            data: {
              permissions: { backupRead: true, backupTrigger: false, accountExport: true },
              backupWorkerAvailable: true,
              accountExportAvailable: true,
            },
          });
        }
        return jsonResponse({ data: { items: [], page: 1, total: 0 } });
      },
    });
    const user = userEvent.setup();
    render(<AdminApp fetchImpl={fetchImpl} />);
    await signIn(user);
    await user.click(await screen.findByRole('menuitem', { name: '备份与导出' }));
    await screen.findByRole('heading', { name: '备份与受控数据导出' });
    expect(screen.getByText('受控运维备份记录')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发起账户导出' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '发起受控备份' })).not.toBeInTheDocument();
    expect(calls.some((call) => call.url === '/admin/backup-export/capabilities')).toBe(true);
  });
});
