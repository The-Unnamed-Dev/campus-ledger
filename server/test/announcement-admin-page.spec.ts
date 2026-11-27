import { runInNewContext } from 'node:vm';
import { adminPage } from '../src/announcements/admin-page.js';

type Handler = (event: { preventDefault(): void }) => unknown;
type Fetch = (path: string, options: RequestInit) => Promise<Response>;

class Element {
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;
  children: Element[] = [];
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  toggleAttribute(name: string, enabled: boolean) {
    if (enabled) this.attributes.set(name, '');
    else this.attributes.delete(name);
  }
  private handlers = new Map<string, Handler>();
  private label = { hidden: false };

  addEventListener(event: string, handler: Handler) { this.handlers.set(event, handler); }
  fire(event: string) { return this.handlers.get(event)?.({ preventDefault: () => undefined }); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  closest() { return this.label; }
  focus() { return undefined; }
}

class Form extends Element {
  readonly button = new Element();
  readonly elements: Record<string, Element>;

  constructor(private readonly defaults: Record<string, string>) {
    super();
    this.elements = Object.fromEntries(Object.keys(defaults).map((name) => [name, new Element()]));
    this.reset();
  }

  querySelector() { return this.button; }
  reset() {
    for (const [name, value] of Object.entries(this.defaults)) this.elements[name]!.value = value;
  }
}

const data = (payload: unknown) => new Response(JSON.stringify({ data: payload }));
const row = (id: string) => ({ id, title: id, body: '正文', publisherId: 'admin', publishedAt: '2026-11-23T00:00:00Z' });
const page = (ids: string[], nextBefore: string | null = null) => data({ items: ids.map(row), nextBefore });

function browser(fetch: Fetch) {
  const login = new Form({ account: '', password: '' });
  const publish = new Form({ audience: 'all', account: '', title: '', body: '' });
  const panel = new Element();
  const status = new Element();
  const history = new Element();
  const more = new Element();
  const refresh = new Element();
  const logout = new Element();
  const elements = new Map([
    ['#login', login], ['#panel', panel], ['#publish', publish], ['#status', status], ['#history', history],
    ['#history-status', new Element()], ['#empty', new Element()], ['#refresh', refresh], ['#more', more], ['#logout', logout],
  ]);
  // 重排版新增的工作区控件：顶栏页签、公告列、用户区与发布抽屉。
  for (const id of ['workspace-nav', 'announcements-tab', 'users-tab', 'columns', 'user-management',
    'composer', 'open-composer', 'compose-view', 'records-view', 'dismiss-composer', 'close-composer']) {
    elements.set('#' + id, new Element());
  }
  runInNewContext(adminPage.match(/<script>([\s\S]*)<\/script>/)![1]!, {
    document: { querySelector: (selector: string) => elements.get(selector), createElement: () => new Element() },
    Headers, FormData: class {
      constructor(form: Form) {
        return Object.entries(form.elements).filter(([, input]) => !input.disabled)
          .map(([name, input]) => [name, input.value]);
      }
    },
    crypto, fetch,
  });
  return {
    panel, status, more, refresh, logout, publish, elements,
    entries: () => history.children.map((item) => item.children[0]!.textContent),
    signIn: (account: string) => {
      login.elements.account!.value = account;
      login.elements.password!.value = 'fixture password';
      return login.fire('submit');
    },
  };
}

function auth(path: string, options: RequestInit): Response | undefined {
  const token = new Headers(options.headers).get('authorization')?.slice('Bearer '.length);
  if (path === '/auth/me') return data({ userId: token });
  if (path === '/auth/login') return data({ token: JSON.parse(String(options.body)).account });
  if (path === '/auth/logout') return data({ loggedOut: true });
}

describe('announcement admin page', () => {
  it('默认停在记录列表，抽屉开关保留草稿，页签可切换用户区', async () => {
    const view = browser(async (path, options) => auth(path, options) ?? page([]));
    const control = (id: string) => view.elements.get('#' + id)!;
    await view.signIn('admin_a');
    expect(control('columns').hidden).toBe(false);
    expect(control('user-management').hidden).toBe(true);
    expect(control('composer').hidden).toBe(true);
    control('open-composer').fire('click');
    expect(control('open-composer').attributes.get('aria-expanded')).toBe('true');
    view.publish.elements.title!.value = '保留草稿';
    control('close-composer').fire('click');
    expect(control('composer').hidden).toBe(true);
    control('users-tab').fire('click');
    expect(control('columns').hidden).toBe(true);
    expect(control('user-management').hidden).toBe(false);
    control('announcements-tab').fire('click');
    control('open-composer').fire('click');
    expect(view.publish.elements.title!.value).toBe('保留草稿');
  });

  it('restores the same administrator’s targeted draft after a 401 and reuses its original key', async () => {
    const attempts: Array<{ key: string | null; body: RequestInit['body'] }> = [];
    const view = browser(async (path, options) => {
      const authenticated = auth(path, options);
      if (authenticated) return authenticated;
      if (options.method !== 'POST') return page([]);
      attempts.push({ key: new Headers(options.headers).get('idempotency-key'), body: options.body });
      if (attempts.length === 1) return new Response('{', { status: 201 });
      if (attempts.length === 2) return new Response(JSON.stringify({ error: { message: '会话已过期' } }), { status: 401 });
      return data(row('original-receipt'));
    });

    await view.signIn('admin_a');
    const fields = view.publish.elements;
    fields.audience!.value = 'account';
    fields.audience!.fire('change');
    fields.account!.value = 'alice';
    fields.title!.value = '定向公告';
    fields.body!.value = '待确认正文';
    await view.publish.fire('submit');
    expect(view.status.textContent).toContain('发布结果未确认');
    await view.publish.fire('submit');
    expect(view.panel.hidden).toBe(true);
    expect(view.status.textContent).toContain('请用原管理员账号重新登录');

    await view.signIn('admin_b');
    expect(fields.title!.value).toBe('');
    expect(fields.body!.value).toBe('');
    expect(fields.account!.value).toBe('');
    view.logout.fire('click');

    await view.signIn('admin_a');
    expect(fields.audience!.value).toBe('account');
    expect(fields.account!.value).toBe('alice');
    expect(fields.body!.value).toBe('待确认正文');
    await view.publish.fire('submit');
    expect(attempts).toHaveLength(3);
    expect(attempts[0]?.key).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[2]).toEqual(attempts[0]);
    expect(view.status.textContent).toContain('original-receipt');
    expect(fields.body!.value).toBe('');
  });

  it('keeps the refreshed cursor when an older page finishes late', async () => {
    let completeOlder!: (response: Response) => void;
    const older = new Promise<Response>((resolve) => { completeOlder = resolve; });
    let firstPageRequests = 0;
    const view = browser(async (path, options) => {
      const authenticated = auth(path, options);
      if (authenticated) return authenticated;
      if (path.endsWith('?before=2')) return older;
      if (path.endsWith('?before=3')) return page(['2', '1']);
      firstPageRequests += 1;
      return firstPageRequests === 1 ? page(['3', '2'], '2') : page(['4', '3'], '3');
    });

    await view.signIn('admin');
    const loadingMore = view.more.fire('click');
    await view.refresh.fire('click');
    expect(view.entries()).toEqual(['4', '3']);
    completeOlder(page(['1']));
    await loadingMore;
    expect(view.entries()).toEqual(['4', '3']);
    expect(view.more.hidden).toBe(false);
    await view.more.fire('click');
    expect(view.entries()).toEqual(['4', '3', '2', '1']);
    expect(view.more.hidden).toBe(true);
  });
});
