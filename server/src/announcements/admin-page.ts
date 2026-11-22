import { createHash } from 'node:crypto';

const script = `
const login = document.querySelector('#login');
const panel = document.querySelector('#panel');
const publish = document.querySelector('#publish');
const account = publish.elements.account;
const status = document.querySelector('#status');
const history = document.querySelector('#history');
const more = document.querySelector('#more');
let token;
let pending;
let before;

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(path, { ...options, headers });
  const payload = await response.json();
  if (!response.ok) {
    if ((response.status === 401 || response.status === 403) && token) {
      await signOut();
    }
    throw Object.assign(new Error(payload.error?.message || '操作失败'), { status: response.status });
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
  const active = token;
  const page = await api('/admin/announcements' + (reset ? '' : '?before=' + encodeURIComponent(before)));
  if (active !== token) return;
  if (reset) history.replaceChildren();
  page.items.forEach(append);
  before = page.nextBefore;
  more.hidden = !before;
  document.querySelector('#empty').hidden = history.children.length !== 0;
}

async function signOut() {
  const active = token;
  token = undefined;
  pending = undefined;
  panel.hidden = true;
  login.hidden = false;
  publish.reset();
  setAudience();
  history.replaceChildren();
  login.elements.account.focus();
  if (active) await api('/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + active } }).catch(() => {});
}

login.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = login.querySelector('button');
  button.disabled = true;
  status.textContent = '正在验证管理员权限…';
  try {
    const response = await api('/auth/login', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(),
    }, body: JSON.stringify(Object.fromEntries(new FormData(login))) });
    token = response.token;
    await load();
    login.hidden = true;
    panel.hidden = false;
    publish.elements.title.focus();
    status.textContent = '';
  } catch (error) {
    await signOut();
    status.textContent = error.message;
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

publish.elements.audience.addEventListener('change', setAudience);
setAudience();

publish.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = publish.querySelector('button');
  const payload = JSON.stringify(Object.fromEntries(new FormData(publish)));
  if (pending && pending.payload !== payload) {
    status.textContent = '上次发布结果未确认。请恢复原内容再重试。';
    return;
  }
  pending ??= { payload, key: crypto.randomUUID() };
  button.disabled = true;
  status.textContent = '正在发布…';
  try {
    const receipt = await api('/admin/announcements', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': pending.key,
    }, body: pending.payload });
    pending = undefined;
    publish.reset();
    setAudience();
    status.textContent = '已发布 · ' + receipt.id;
    try { await load(); } catch (error) { status.textContent += ' · 历史刷新失败：' + error.message; }
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 429) pending = undefined;
    status.textContent = pending ? '发布结果未确认。请保留原内容重试。' : error.message;
  } finally { button.disabled = false; }
});

document.querySelector('#logout').addEventListener('click', async () => {
  await signOut();
  status.textContent = '已退出。';
});
for (const [selector, reset] of [['#refresh', true], ['#more', false]]) {
  document.querySelector(selector).addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    const button = event.currentTarget;
    status.textContent = '正在加载发布记录…';
    try { await load(reset); status.textContent = ''; }
    catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
}
`;

const hash = createHash('sha256').update(script).digest('base64');
export const adminPageCsp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

export const adminPage = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>公告管理 · 青禾记账</title>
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
  ul { list-style:none; padding:0; margin:0; }
  li { border-top:1px solid var(--rule); padding:1rem 0; overflow-wrap:anywhere; }
  li small { display:block; color:var(--muted); }
  li p { margin:.5rem 0 0; white-space:pre-wrap; }
  @media(max-width:48rem) { #columns { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header><div>青禾记账</div><h1>公告管理</h1></header>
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
<p id="empty" hidden>暂无发布记录。</p>
<ul id="history"></ul>
<button id="more" class="secondary" hidden>加载更多</button>
</section>
</div>
</div>
</main>
<script>${script}</script>
</body>
</html>`;
