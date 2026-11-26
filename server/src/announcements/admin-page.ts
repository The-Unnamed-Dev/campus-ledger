import { createHash } from 'node:crypto';
import { userManagementMarkup, userManagementScript } from './admin-users-page.js';

const script = `
const login = document.querySelector('#login');
const panel = document.querySelector('#panel');
const publish = document.querySelector('#publish');
const publishButton = publish.querySelector('button');
const account = publish.elements.account;
const status = document.querySelector('#status');
const history = document.querySelector('#history');
const historyStatus = document.querySelector('#history-status');
const empty = document.querySelector('#empty');
const more = document.querySelector('#more');
const pendingByUser = new Map();
let session;
let before;
let historyRequest;

async function api(path, options = {}, active = session) {
  const headers = new Headers(options.headers);
  if (active) headers.set('Authorization', 'Bearer ' + active.token);
  const response = await fetch(path, { ...options, headers });
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error?.message || '操作失败';
    if ((response.status === 401 || response.status === 403) && active && active === session) {
      signOut(message);
    }
    throw Object.assign(new Error(message), { status: response.status });
  }
  return payload.data;
}

function append(row) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  const meta = document.createElement('small');
  const body = document.createElement('p');
  title.textContent = row.title;
  meta.textContent = [row.targetAccount || '全员', new Date(row.publishedAt).toLocaleString(),
    '发布者 ' + row.publisherId, '编号 ' + row.id].join(' · ');
  body.textContent = row.body;
  item.append(title, meta, body);
  history.append(item);
}

async function load(reset = true) {
  if (!session || (!reset && (historyRequest || !before))) return;
  const request = {};
  historyRequest = request;
  more.disabled = true;
  historyStatus.textContent = '正在加载发布记录…';
  try {
    const page = await api('/admin/announcements' + (reset ? '' : '?before=' + encodeURIComponent(before)));
    if (historyRequest !== request) return;
    if (reset) history.replaceChildren();
    page.items.forEach(append);
    before = page.nextBefore;
    more.hidden = !before;
    empty.hidden = history.children.length !== 0;
    historyStatus.textContent = '';
  } catch (error) {
    if (historyRequest === request) historyStatus.textContent = error.message;
    throw error;
  } finally {
    if (historyRequest === request) {
      historyRequest = undefined;
      more.disabled = false;
    }
  }
}

function signOut(message) {
  const active = session;
  session = undefined;
  historyRequest = undefined;
  before = undefined;
  panel.hidden = true;
  login.hidden = false;
  publish.reset();
  setAudience();
  publishButton.disabled = false;
  history.replaceChildren();
  clearUserManagement();
  historyStatus.textContent = '';
  empty.hidden = true;
  more.hidden = true;
  more.disabled = false;
  status.textContent = active && pendingByUser.has(active.userId)
    ? message + ' 有发布结果待确认。请用原管理员账号重新登录。'
    : message;
  login.elements.account.focus();
  if (active) void api('/auth/logout', { method: 'POST' }, active).catch(() => {});
}

login.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = login.querySelector('button');
  button.disabled = true;
  status.textContent = '正在验证管理员权限…';
  let active;
  try {
    const { token } = await api('/auth/login', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(),
    }, body: JSON.stringify(Object.fromEntries(new FormData(login))) });
    active = { token };
    session = active;
    const { userId } = await api('/auth/me');
    if (typeof userId !== 'string' || !userId) throw new Error('无法确认管理员账号。');
    active.userId = userId;
    await load();
    if (session !== active) return;
    const pending = pendingByUser.get(userId);
    if (pending) restoreDraft(pending);
    login.hidden = true;
    panel.hidden = false;
    showUserPending();
    publish.elements.title.focus();
    status.textContent = pending ? '已恢复待确认公告。请核对原内容后重试。' : '';
  } catch (error) {
    if (session === active) signOut(error.message);
  } finally {
    login.elements.password.value = '';
    button.disabled = false;
  }
});

function setAudience() {
  account.disabled = publish.elements.audience.value === 'all';
  account.required = !account.disabled;
  account.closest('label').hidden = account.disabled;
}

function restoreDraft(pending) {
  const draft = JSON.parse(pending.payload);
  publish.elements.audience.value = draft.audience;
  account.value = draft.account ?? '';
  publish.elements.title.value = draft.title;
  publish.elements.body.value = draft.body;
  setAudience();
}

publish.elements.audience.addEventListener('change', setAudience);
setAudience();

publish.addEventListener('submit', async (event) => {
  event.preventDefault();
  const active = session;
  if (!active?.userId || publishButton.disabled) return;
  const payload = JSON.stringify(Object.fromEntries(new FormData(publish)));
  const pending = pendingByUser.get(active.userId) ?? { payload, key: crypto.randomUUID() };
  if (pending.payload !== payload) {
    restoreDraft(pending);
    status.textContent = '已恢复待确认公告。请核对原内容后重试。';
    return;
  }
  pendingByUser.set(active.userId, pending);
  publishButton.disabled = true;
  status.textContent = '正在发布…';
  try {
    const receipt = await api('/admin/announcements', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': pending.key,
    }, body: pending.payload });
    if (session !== active) return;
    pendingByUser.delete(active.userId);
    publish.reset();
    setAudience();
    status.textContent = '已发布 · ' + receipt.id;
    await load().catch(() => {});
  } catch (error) {
    if (session !== active) return;
    if (error.status >= 400 && error.status < 500 && error.status !== 429) {
      pendingByUser.delete(active.userId);
      status.textContent = error.message;
    } else {
      status.textContent = '发布结果未确认。请保留原内容重试。';
    }
  } finally {
    if (session === active) publishButton.disabled = false;
  }
});

document.querySelector('#logout').addEventListener('click', () => signOut('已退出。'));
for (const [selector, reset] of [['#refresh', true], ['#more', false]]) {
  document.querySelector(selector).addEventListener('click', () => load(reset).catch(() => {}));
}
${userManagementScript}
`;

const hash = createHash('sha256').update(script).digest('base64');
export const adminPageCsp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

export const adminPage = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>后台管理 · 青禾记账</title>
<style>
  :root { color-scheme: light; --ink:#182923; --muted:#485e54; --rule:#c8d6ca; --paper:#f6f8f3; --accent:#184f3b; }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; font:1rem/1.55 system-ui,sans-serif; color:var(--ink); background:var(--paper); }
  header { background:var(--accent); color:white; padding:1.5rem max(1.25rem,calc((100vw - 68rem)/2)); }
  h1 { margin:.2rem 0 0; font-size:2rem; } h2 { margin:0 0 1.25rem; font-size:1.35rem; }
  main { max-width:70.5rem; margin:auto; padding:1.25rem; }
  #columns { display:grid; grid-template-columns:minmax(0,5fr) minmax(0,6fr); gap:1.5rem; align-items:start; }
  section, #login { background:white; border:1px solid var(--rule); border-radius:.75rem; padding:1.5rem; }
  #login { max-width:25rem; margin:1.5rem auto; }
  label { display:grid; gap:.35rem; margin-bottom:1rem; font-weight:600; }
  input, select, textarea, button { font:inherit; border-radius:.35rem; padding:.6rem .75rem; }
  input, select, textarea { width:100%; border:1px solid var(--muted); background:white; color:var(--ink); }
  textarea { resize:vertical; }
  button { cursor:pointer; background:var(--accent); color:white; border:1px solid var(--accent); }
  button.secondary { background:white; color:var(--accent); }
  button:disabled { opacity:.65; cursor:wait; }
  :focus-visible { outline:3px solid #8a480e; outline-offset:3px; }
  .toolbar { display:flex; justify-content:space-between; align-items:baseline; gap:.75rem; flex-wrap:wrap; }
  #logout { margin-bottom:1rem; }
  #status { min-height:1.55em; color:var(--muted); }
  #history-status { margin:0; color:var(--muted); }
  ul { list-style:none; padding:0; margin:0; }
  li { border-top:1px solid var(--rule); padding:1rem 0; overflow-wrap:anywhere; }
  li small { display:block; color:var(--muted); }
  li p { margin:.5rem 0 0; white-space:pre-wrap; }
  @media(max-width:48rem) { #columns { grid-template-columns:1fr; } }
  #user-management { margin-top:1.5rem; }
  #user-search { display:flex; align-items:end; flex-wrap:wrap; gap:.75rem; }
  #user-search label { margin:0; }
  #user-rows { display:grid; gap:.5rem; margin-top:1rem; }
  #user-rows li { border-top:1px solid var(--rule); padding:.75rem 0; }
  #user-rows button { margin-top:.5rem; }
  /* 资料编辑以模态弹窗呈现；宽屏留边距，窄屏铺满可视区，不产生横向滚动。 */
  #user-detail { width:min(32rem,calc(100vw - 2rem)); max-height:calc(100vh - 2rem); overflow:auto;
    border:1px solid var(--rule); border-radius:.75rem; padding:1.5rem; background:white; color:var(--ink); }
  #user-detail::backdrop { background:rgb(24 41 35 / .45); }
  #user-detail h3 { margin:0 0 .75rem; font-size:1.2rem; overflow-wrap:anywhere; }
  #user-detail form { margin:1rem 0; }
  #user-detail ul { margin-top:.75rem; }
  #user-detail li { font-size:.9rem; }
</style>
</head>
<body>
<header><div>青禾记账</div><h1>后台管理</h1></header>
<main>
<p id="status" role="status"></p>
<form id="login">
<h2>管理员登录</h2>
<label>账号<input name="account" autocomplete="username" required></label>
<label>密码<input type="password" name="password" autocomplete="current-password" required></label>
<button>登录</button>
</form>
<div id="panel" hidden>
<button id="logout" class="secondary">退出登录</button>
<div id="columns">
<section aria-labelledby="compose-heading">
<h2 id="compose-heading">发布公告</h2>
<form id="publish">
<label>可见范围<select name="audience"><option value="all">全员</option><option value="account">指定账号</option></select></label>
<label>目标账号<input name="account" pattern="[a-z][a-z0-9_]{3,31}"></label>
<label>标题<input name="title" maxlength="120" required></label>
<label>正文<textarea name="body" rows="7" maxlength="4000" required></textarea></label>
<button>发布公告</button>
</form>
</section>
<section aria-labelledby="history-heading">
<div class="toolbar"><h2 id="history-heading">发布记录</h2><button id="refresh" class="secondary">刷新</button></div>
<p id="history-status" role="status"></p>
<p id="empty" hidden>暂无发布记录。</p>
<ul id="history"></ul>
<button id="more" class="secondary" hidden>加载更多</button>
</section>
</div>
${userManagementMarkup}
</div>
</main>
<script>${script}</script>
</body>
</html>`;
