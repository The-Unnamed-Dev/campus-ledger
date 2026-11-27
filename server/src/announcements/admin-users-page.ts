export const userManagementScript = `
const userSearch = document.querySelector('#user-search');
const userRows = document.querySelector('#user-rows');
const userMore = document.querySelector('#user-more');
const userDetail = document.querySelector('#user-detail');
const userStatus = document.querySelector('#user-status');
const userRetry = document.querySelector('#user-retry');
const pendingUserChanges = new Map();
let userSearchRequest;
let userQuery;
let userBefore;
let selectedUser;
let userWrite;

function clearUserManagement() {
  if (!userSearch) return;
  userSearchRequest = undefined;
  userQuery = undefined;
  userBefore = undefined;
  selectedUser = undefined;
  userSearch.reset();
  userRows.replaceChildren();
  closeUserDialog();
  userMore.hidden = true;
  userRetry.hidden = true;
  userStatus.textContent = '';
}

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function addUserRow(user) {
  const row = document.createElement('li');
  const edit = element('button', '管理 ' + user.account);
  edit.type = 'button';
  edit.className = 'secondary';
  edit.addEventListener('click', () => showUser(user, edit));
  const meta = [
    user.enabled ? '已启用' : '已停用',
    user.online ? '在线' : '离线',
    user.role === 'admin' ? '管理员' : '普通用户',
    '注册于 ' + new Date(user.createdAt).toLocaleString(),
  ];
  row.append(element('strong', user.account), element('small', meta.join(' · ')), edit);
  userRows.append(row);
}

async function searchUsers(reset) {
  const active = session;
  if (!active?.userId || (!reset && !userBefore)) return;
  const request = {};
  userSearchRequest = request;
  userMore.disabled = true;
  userStatus.textContent = '正在查询…';
  const query = reset ? new URLSearchParams([...new FormData(userSearch)].filter(([, value]) => value)) : userQuery;
  const pageQuery = new URLSearchParams(query);
  if (!reset) pageQuery.set('before', userBefore);
  try {
    const result = await api('/admin/users?' + pageQuery, {}, active);
    if (session !== active || userSearchRequest !== request) return;
    if (reset) userRows.replaceChildren();
    userQuery = query;
    result.items.forEach(addUserRow);
    userBefore = result.nextBefore;
    userMore.hidden = !userBefore;
    userStatus.textContent = userRows.children.length ? '' : '没有符合条件的账号。';
  } catch (error) {
    if (session === active && userSearchRequest === request) userStatus.textContent = error.message;
  } finally {
    if (userSearchRequest === request) userMore.disabled = false;
  }
}

// 关闭弹窗的唯一出口：清内容与收起模态必须同时发生。
// 只清内容不收模态会留下一个铺满视口的遮罩层，用户看不到任何可点的东西。
function closeUserDialog() {
  selectedUser = undefined;
  userDetail.replaceChildren();
  if (userDetail.open) userDetail.close();
}

// 焦点归还给触发弹窗的按钮：模态关闭后焦点不能落到 body 上，否则键盘用户会丢失位置。
let dialogOpener;

function showUser(user, opener) {
  selectedUser = user;
  dialogOpener = opener ?? dialogOpener;
  userDetail.replaceChildren();
  const close = element('button', '关闭');
  close.type = 'button';
  close.className = 'secondary';
  close.setAttribute('aria-label', '关闭资料窗口');
  close.addEventListener('click', () => closeUserDialog());
  userDetail.append(element('h3', user.account), close);

  const statusButton = element('button', user.enabled ? '停用账号' : '启用账号');
  statusButton.type = 'button';
  statusButton.className = 'secondary';
  const confirmStatus = document.createElement('div');
  confirmStatus.hidden = true;
  const confirmButton = element('button', '确认停用');
  const cancelButton = element('button', '取消停用');
  confirmButton.type = 'button';
  cancelButton.type = 'button';
  cancelButton.className = 'secondary';
  function hideConfirmation() {
    confirmStatus.hidden = true;
    statusButton.focus();
  }
  statusButton.addEventListener('click', () => {
    if (!user.enabled) {
      changeUser(user, 'status', { enabled: true, version: user.securityVersion });
      return;
    }
    confirmStatus.hidden = false;
    cancelButton.focus();
  });
  cancelButton.addEventListener('click', hideConfirmation);
  confirmButton.addEventListener('click', () => {
    hideConfirmation();
    changeUser(user, 'status', { enabled: false, version: user.securityVersion });
  });
  confirmStatus.append(element('p', '停用后，此账号的现有会话会立即失效。'),
    confirmButton, cancelButton);

  const form = document.createElement('form');
  const inputs = [['昵称', 'nickname', 20], ['学校', 'school', 100], ['年级', 'grade', 32]];
  for (const [label, name, maxLength] of inputs) {
    const field = element('label', label);
    const input = document.createElement('input');
    input.name = name;
    input.maxLength = maxLength;
    input.value = user.profile?.[name] ?? '';
    field.append(input);
    form.append(field);
  }
  form.append(element('button', '保存资料'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const payload = { version: user.profile?.version ?? 0 };
    for (const [name, value] of new FormData(form)) {
      const original = user.profile?.[name] ?? '';
      if (value.trim() !== original) payload[name] = name !== 'nickname' && !value.trim() ? null : value.trim();
    }
    if (Object.keys(payload).length === 1) {
      userStatus.textContent = '资料没有变更。';
      return;
    }
    changeUser(user, 'profile', payload);
  });
  const audits = document.createElement('ul');
  const auditButton = element('button', '查看操作记录');
  auditButton.type = 'button';
  auditButton.className = 'secondary';
  auditButton.addEventListener('click', async () => {
    const active = session;
    auditButton.disabled = true;
    try {
      const rows = await api('/admin/users/' + encodeURIComponent(user.id) + '/audit', {}, active);
      if (session !== active || selectedUser !== user) return;
      audits.replaceChildren(...rows.map(row => element('li', [
        new Date(row.createdAt).toLocaleString(),
        row.operation === 'profile' ? '更新 ' + row.changedFields : (row.enabled ? '启用账号' : '停用账号'),
        '操作者 ' + row.actorId,
        row.announcementId ? '公告 ' + row.announcementId : '',
      ].filter(Boolean).join(' · '))));
      if (!rows.length) audits.append(element('li', '暂无操作记录。'));
    } catch (error) {
      if (session === active && selectedUser === user) userStatus.textContent = error.message;
    } finally { auditButton.disabled = false; }
  });
  userDetail.append(statusButton, confirmStatus, form, auditButton, audits);

  if (userDetail.showModal) {
    if (!userDetail.open) userDetail.showModal();
  } else {
    userDetail.hidden = false;
  }
  const heading = userDetail.querySelector('h3');
  heading.tabIndex = -1;
  heading.focus();
}

function changeUser(user, operation, payload) {
  const active = session;
  if (!active?.userId || userWrite) return;
  if (pendingUserChanges.has(active.userId)) {
    userStatus.textContent = '请先核对待确认的用户操作。';
    return;
  }
  pendingUserChanges.set(active.userId, { path: '/admin/users/' + encodeURIComponent(user.id) + '/' + operation,
    payload: JSON.stringify(payload), key: crypto.randomUUID() });
  sendUserChange();
}

function showUserPending() {
  if (!userRetry) return;
  userRetry.hidden = !session?.userId || !pendingUserChanges.has(session.userId);
}

async function sendUserChange() {
  const active = session;
  const pending = pendingUserChanges.get(active?.userId);
  if (!pending || userWrite) return;
  userWrite = pending;
  userRetry.disabled = true;
  userStatus.textContent = '正在保存…';
  try {
    const receipt = await api(pending.path, { method: 'PATCH', headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': pending.key,
    }, body: pending.payload }, active);
    pendingUserChanges.delete(active.userId);
    if (session !== active) return;
    closeUserDialog();
    await searchUsers(true);
    if (session === active) {
      userStatus.textContent = '已保存 · 记录 ' + receipt.id;
      // 刷新会替换掉触发弹窗的按钮，焦点不能落在已脱离文档的节点上；落到状态行更稳。
      userStatus.focus?.();
    }
  } catch (error) {
    if ([400, 404, 409].includes(error.status)) pendingUserChanges.delete(active.userId);
    if (session === active) userStatus.textContent = pendingUserChanges.has(active.userId)
      ? '结果未确认。请使用原请求重试。' : error.message;
  } finally {
    userWrite = undefined;
    userRetry.disabled = false;
    showUserPending();
  }
}

userSearch?.addEventListener('submit', event => { event.preventDefault(); searchUsers(true); });
userMore?.addEventListener('click', () => searchUsers(false));
userRetry?.addEventListener('click', sendUserChange);
// 关闭按钮与 Esc 都走同一个出口；关闭后把焦点还给触发按钮。
userDetail?.addEventListener('close', () => {
  selectedUser = undefined;
  userDetail.replaceChildren();
  // 保存成功会刷新列表，原来的触发按钮已被替换掉；焦点不能落到已脱离文档的节点上。
  if (dialogOpener?.isConnected !== false) dialogOpener?.focus();
});
`;

export const userManagementMarkup = `
<section id="user-management" aria-labelledby="users-heading">
<h2 id="users-heading">用户管理</h2>
<form id="user-search">
  <label>账号前缀<input name="account" pattern="[a-z][a-z0-9_]{0,31}"></label>
  <label>用户 ID<input name="id" pattern="[a-f0-9]{32}" maxlength="32"></label>
  <label>昵称<input name="nickname" maxlength="20"></label>
  <label>注册日期起点（UTC）<input name="from" type="date"></label>
  <label>注册日期终点（UTC，不含）<input name="to" type="date"></label>
  <button>查找用户</button>
</form>
<p id="user-status" role="status" tabindex="-1"></p>
<button id="user-retry" class="secondary" hidden>核对待确认操作</button>
<ul id="user-rows"></ul>
<button id="user-more" class="secondary" hidden>加载更多用户</button>
<dialog id="user-detail" aria-modal="true"></dialog>
</section>
`;
