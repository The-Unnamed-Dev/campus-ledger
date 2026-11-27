import { createHash } from 'node:crypto';
import { userManagementMarkup, userManagementScript } from './admin-users-page.js';

const script = `
const login = document.querySelector('#login');
const panel = document.querySelector('#panel');
const publish = document.querySelector('#publish');
const publishButton = document.querySelector('#submit-announcement') ?? publish.querySelector('button');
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
const nav = document.querySelector('#workspace-nav');
const logout = document.querySelector('#logout');
const announcementTab = document.querySelector('#announcements-tab');
const usersTab = document.querySelector('#users-tab');
const columns = document.querySelector('#columns');
const users = document.querySelector('#user-management');
const composer = document.querySelector('#composer');
const openComposer = document.querySelector('#open-composer');
const composeView = document.querySelector('#compose-view');
const recordsView = document.querySelector('#records-view');

function compose(open, restoreFocus = true) {
  composer.hidden = !open;
  columns.toggleAttribute('data-composing', open);
  openComposer.setAttribute('aria-expanded', String(open));
  composeView?.setAttribute('aria-pressed', String(open));
  recordsView?.setAttribute('aria-pressed', String(!open));
  if (!restoreFocus) return;
  if (open) (publish.elements.audienceChoice ? publish.querySelector('input[name=audienceChoice]:checked') : publish.elements.audience).focus();
  else openComposer.focus();
}

function workspace(showUsers) {
  columns.hidden = showUsers;
  users.hidden = !showUsers;
  announcementTab.setAttribute('aria-pressed', String(!showUsers));
  usersTab.setAttribute('aria-pressed', String(showUsers));
}

announcementTab.addEventListener('click', () => workspace(false));
usersTab.addEventListener('click', () => workspace(true));
openComposer.addEventListener('click', () => compose(true));
composeView?.addEventListener('click', () => compose(true));
recordsView?.addEventListener('click', () => compose(false));
document.querySelector('#dismiss-composer')?.addEventListener('click', () => compose(false));
document.querySelector('#close-composer').addEventListener('click', () => compose(false));
composer.addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); compose(false); }
});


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
  const title = document.createElement('button');
  const details = document.createElement('div');
  title.type = 'button';
  title.className = 'record-title';
  title.setAttribute('aria-expanded', 'false');
  details.className = 'record-details';
  details.hidden = true;
  title.addEventListener('click', () => {
    details.hidden = !details.hidden;
    title.setAttribute('aria-expanded', String(!details.hidden));
  });
  const date = document.createElement('time');
  const audience = document.createElement('span');
  const meta = document.createElement('small');
  const body = document.createElement('p');
  title.textContent = row.title;
  date.dateTime = row.publishedAt;
  date.textContent = new Date(row.publishedAt).toLocaleString();
  audience.textContent = row.targetAccount || '全员';
  meta.textContent = '发布者 ' + row.publisherId + ' · 编号 ' + row.id;
  body.textContent = row.body;
  details.append(meta, body);
  item.append(title, date, audience, details);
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
  nav.hidden = true;
  logout.hidden = true;
  workspace(false);
  compose(false, false);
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
    nav.hidden = false;
    logout.hidden = false;
    workspace(false);
    showUserPending();
    if (pending) compose(true);
    else { compose(false, false); openComposer.focus(); }
    status.textContent = pending ? '已恢复待确认公告。请核对原内容后重试。' : '';
  } catch (error) {
    if (session === active) signOut(error.message);
  } finally {
    login.elements.password.value = '';
    button.disabled = false;
  }
});

function setAudience() {
  const choice = publish.elements.audienceChoice;
  if (choice) choice.value = publish.elements.audience.value;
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
publish.addEventListener('change', event => {
  if (event.target?.name !== 'audienceChoice') return;
  publish.elements.audience.value = event.target.value;
  setAudience();
});
setAudience();

publish.addEventListener('submit', async (event) => {
  event.preventDefault();
  const active = session;
  if (!active?.userId || publishButton.disabled) return;
  const form = new FormData(publish);
  const fields = Object.fromEntries(form);
  delete fields.audienceChoice;
  const payload = JSON.stringify(fields);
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
    compose(false, !columns.hidden);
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
  :root { color-scheme:light; --ink:#171c1b; --muted:#50575a; --line:#c9c8c5; --paper:#f4f2f0; --surface:#faf9f7; --accent:#195956; --selection:#dce8e3; --bar:5rem; }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  /* body 撑满视口、main 吃掉顶栏之外的全部高度：登录卡片的居中不再依赖顶栏的固定高度。 */
  body { margin:0; min-height:100dvh; display:flex; flex-direction:column; font:1.0625rem/1.55 system-ui,sans-serif; color:var(--ink); background:var(--paper); }
  .topbar { display:flex; align-items:center; gap:clamp(1.25rem,4vw,4rem); min-height:var(--bar); background:var(--accent); color:white; padding:.625rem clamp(1rem,2.5vw,2.5rem); }
  .brand { display:flex; align-items:center; gap:1.45rem; white-space:nowrap; }
  .brand strong { font-size:1.9rem; letter-spacing:.02em; }
  .brand span { font-size:1.25rem; border-left:1px solid #b2cdca; padding-left:1.45rem; }
  nav { display:flex; align-items:center; gap:1rem; }
  nav button, #logout { font-size:1.125rem; color:white; background:transparent; border-color:transparent; padding:.65rem 1.55rem; }
  nav button[aria-pressed="true"] { background:var(--paper); color:var(--accent); }
  #logout { margin-left:auto; font-size:1rem; padding:.5rem .75rem; }
  /* 登录态尚未建立时，把登录卡片在顶栏以下的剩余空间里水平、垂直居中。 */
  main { width:100%; flex:1; display:flex; flex-direction:column; }
  #panel { width:100%; flex:1; display:flex; flex-direction:column; }
  h1, h2, h3, p { margin-top:0; }
  h1 { margin:0; font-size:2rem; letter-spacing:.01em; }
  h2 { margin-bottom:1rem; font-size:1.3rem; }
  #columns { display:grid; grid-template-columns:minmax(0,1fr); flex:1; min-height:0; }
  #columns[data-composing] { grid-template-columns:minmax(0,66fr) minmax(24rem,34fr); }
  .history-workspace, #user-management { min-width:0; padding:1.45rem clamp(1rem,2.3vw,2.25rem) 2rem; }
  #user-management { flex:1; }
  .history-workspace h1 { margin-left:.4rem; }
  .subnav { display:flex; gap:1rem; border-bottom:1px solid var(--line); margin:0 0 1.6rem; }
  .subnav button { color:var(--muted); background:transparent; border:0; border-bottom:3px solid transparent; border-radius:0; padding:.8rem 1.5rem .65rem; }
  .subnav button[aria-pressed="true"] { color:var(--accent); border-bottom-color:var(--accent); }
  .actions { display:flex; gap:.75rem; align-items:center; flex-wrap:wrap; }
  .history-actions { justify-content:space-between; margin-bottom:1.45rem; }
  #open-composer { padding:.65rem 2rem; }
  /* 登录卡片在**视口**正中，不跟随顶栏高度偏移；窄屏时限制高度并允许内部滚动。 */
  #login { position:fixed; inset:0; margin:auto; width:min(25rem,calc(100vw - 2rem)); height:max-content;
    max-height:calc(100dvh - 2rem); overflow:auto; padding:1.75rem; background:var(--surface);
    border:1px solid var(--line); border-radius:6px; }
  #composer { display:flex; flex-direction:column; border-left:1px solid #b8b8b5; background:var(--paper); min-width:0; }
  .drawer-header { display:flex; align-items:center; justify-content:space-between; gap:1rem; border-bottom:1px solid var(--line); padding:1.35rem clamp(1rem,2vw,2rem); }
  .drawer-header h2 { font-size:1.9rem; line-height:1.2; margin:0; }
  #dismiss-composer { background:transparent; color:var(--muted); border:0; padding:.2rem .45rem; font-size:1.8rem; line-height:1; }
  #publish { flex:1; display:flex; flex-direction:column; padding:1.5rem clamp(1rem,2vw,2rem) 1.75rem; }
  label { display:grid; gap:.375rem; margin-bottom:1.25rem; font-weight:650; }
  input, select, textarea, button { font:inherit; border-radius:5px; padding:.55rem .75rem; }
  input, select, textarea { width:100%; border:1px solid #929590; background:var(--surface); color:var(--ink); }
  .audience { display:flex; gap:1.1rem; padding:0; border:0; margin:0 0 1.25rem; }
  .audience legend { font-weight:650; margin-bottom:.5rem; }
  .audience label { display:flex; align-items:center; margin:0; font-weight:500; }
  .audience input { width:1.15rem; height:1.15rem; margin:0; accent-color:var(--accent); }
  textarea { min-height:13rem; resize:vertical; }
  button { cursor:pointer; white-space:nowrap; background:var(--accent); color:white; border:1px solid var(--accent); font-weight:650; }
  button.secondary { background:transparent; border-color:#929590; color:var(--ink); }
  button:disabled { opacity:.65; cursor:wait; }
  :focus-visible { outline:2px solid #24736c; outline-offset:3px; }
  .topbar :focus-visible { outline-color:white; }
  #publish .actions { justify-content:flex-end; border-top:1px solid var(--line); padding-top:1.25rem; margin-top:auto; }
  #publish .actions button { min-width:7rem; }
  #status { padding:0 clamp(1rem,2.3vw,2.25rem); margin:.75rem 0 0; }
  #status, #history-status { color:var(--muted); }
  #status:empty, #history-status:empty { display:none; }
  ul { list-style:none; padding:0; margin:0; }
  li { border-top:1px solid var(--line); padding:.75rem 1rem; overflow-wrap:anywhere; }
  li small { display:block; color:var(--muted); }
  li p { margin:.45rem 0 0; white-space:pre-wrap; }
  #history { border:1px solid var(--line); border-top:0; border-radius:0 0 6px 6px; background:var(--paper); overflow:hidden; }
  #history:empty, .history-labels:has(+ #history:empty) { display:none; }
  .history-labels, #history li { display:grid; grid-template-columns:minmax(8rem,19%) minmax(0,1fr) minmax(6rem,19%); gap:.35rem .75rem; }
  .history-labels { background:#e7e6e3; border:1px solid var(--line); border-radius:6px 6px 0 0; padding:.8rem 1rem; font-weight:700; }
  #history li { padding:.72rem 1rem; align-items:center; }
  #history li:first-child { border-top:0; }
  #history li:has([aria-expanded="true"]) { background:var(--selection); box-shadow:inset 0 0 0 1px var(--accent); }
  .record-title { grid-column:2; grid-row:1; text-align:left; color:var(--ink); background:transparent; border:0; border-radius:2px; padding:0; white-space:normal; font-weight:600; overflow-wrap:anywhere; }
  .record-title:hover { text-decoration:underline; }
  #history li time { grid-column:1; grid-row:1; color:var(--ink); font-variant-numeric:tabular-nums; }
  #history li span { grid-column:3; grid-row:1; }
  .record-details { grid-column:2 / -1; }
  #more, #user-more { margin-top:1rem; }
  #user-search { display:flex; align-items:end; flex-wrap:wrap; gap:.75rem 1rem; }
  #user-search label { margin:0; }
  #user-rows { display:grid; gap:.25rem; margin-top:1rem; }
  #user-rows li { border-top:1px solid var(--line); padding:.8rem 0; }
  #user-rows button { margin-top:.5rem; }
  /* 资料编辑以模态弹窗呈现；宽屏留边距，窄屏铺满可视区，不产生横向滚动。 */
  #user-detail { width:min(32rem,calc(100vw - 2rem)); max-height:calc(100vh - 2rem); overflow:auto;
    border:1px solid var(--line); border-radius:8px; padding:1.75rem; background:var(--surface); color:var(--ink); }
  #user-detail::backdrop { background:rgb(23 28 27 / .45); }
  #user-detail h3 { margin:0 0 .75rem; font-size:1.3rem; overflow-wrap:anywhere; }
  #user-detail form { margin:1rem 0; }
  #user-detail ul { margin-top:.75rem; }
  #user-detail li { font-size:.92rem; }
  @media(max-width:54rem) {
    .topbar { gap:.65rem; flex-wrap:wrap; }
    .brand span { display:none; }
    nav { gap:.25rem; }
    nav button { padding:.45rem .6rem; }
    #columns[data-composing] { grid-template-columns:minmax(0,1fr); }
    #composer { grid-row:1; border-left:0; border-bottom:1px solid var(--line); }
  }
  @media(max-width:32rem) {
    .history-labels { display:none; }
    #history { border-top:1px solid var(--line); border-radius:6px; }
    #history li { grid-template-columns:minmax(0,1fr) auto; }
    #history li time { grid-column:1; grid-row:2; }
    #history li span { grid-column:2; grid-row:2; }
    .record-title, .record-details { grid-column:1 / -1; }
  }
</style>
</head>
<body>
<header class="topbar">
<div class="brand"><strong>青禾記帳</strong><span>校園記帳管理台</span></div>
<nav id="workspace-nav" aria-label="后台管理" hidden>
<button id="announcements-tab" type="button" aria-controls="columns" aria-pressed="true">公告管理</button>
<button id="users-tab" type="button" aria-controls="user-management" aria-pressed="false">使用者管理</button>
</nav>
<button id="logout" type="button" hidden>退出登录</button>
</header>
<main>
<p id="status" role="status"></p>
<form id="login">
<h2>管理员登录</h2>
<label>账号<input name="account" autocomplete="username" required></label>
<label>密码<input type="password" name="password" autocomplete="current-password" required></label>
<button>登录</button>
</form>
<div id="panel" hidden>
<div id="columns">
<section class="history-workspace" aria-labelledby="history-heading">
<h1 id="history-heading">公告管理</h1>
<div class="subnav" aria-label="公告操作">
<button id="compose-view" type="button" aria-controls="composer" aria-pressed="false">發布公告</button>
<button id="records-view" type="button" aria-pressed="true">發布紀錄</button>
</div>
<div class="actions history-actions">
<button id="open-composer" type="button" aria-controls="composer" aria-expanded="false">發布公告</button>
<button id="refresh" class="secondary">重新整理</button>
</div>
<p id="history-status" role="status"></p>
<p id="empty" hidden>暂无发布记录。</p>
<div class="history-labels" aria-hidden="true"><span>發布日期</span><span>標題</span><span>發布對象</span></div>
<ul id="history"></ul>
<button id="more" class="secondary" hidden>加载更多</button>
</section>
<aside id="composer" aria-labelledby="compose-heading" hidden>
<div class="drawer-header"><h2 id="compose-heading">發布公告</h2><button id="dismiss-composer" aria-label="關閉發布表單" type="button">×</button></div>
<form id="publish">
<fieldset class="audience">
<legend>發布對象</legend>
<label><input name="audienceChoice" type="radio" value="all" checked>全員</label>
<label><input name="audienceChoice" type="radio" value="account">指定帳號</label>
<select name="audience" hidden><option value="all">全員</option><option value="account">指定帳號</option></select>
</fieldset>
<label>目標帳號<input name="account" pattern="[a-z][a-z0-9_]{3,31}"></label>
<label>標題<input name="title" maxlength="120" required></label>
<label>內文<textarea name="body" rows="7" maxlength="4000" required></textarea></label>
<div class="actions"><button id="close-composer" class="secondary" type="button">取消</button><button id="submit-announcement">發布</button></div>
</form>
</aside>
</div>
${userManagementMarkup}
</div>
</main>
<script>${script}</script>
</body>
</html>`;
