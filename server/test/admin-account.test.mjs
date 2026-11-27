import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs, operatorIdentity, changeRole, formatOutcome, exitCodeFor, formatFailure,
  OPERATIONS, OPERATOR_MAX, TARGET_ROLE } from '../scripts/admin-account.mjs';

test('只接受 grant/revoke 与规范账号，缺 --confirm 直接失败', () => {
  assert.deepEqual(OPERATIONS, ['grant', 'revoke']);
  assert.deepEqual(parseArgs(['grant', 'admin_one', '--confirm', 'isolated_local_1']),
    { operation: 'grant', account: 'admin_one', confirm: 'isolated_local_1', reason: undefined });
  assert.deepEqual(parseArgs(['revoke', 'admin_one', '--confirm', 'db1', '--reason', '离岗']),
    { operation: 'revoke', account: 'admin_one', confirm: 'db1', reason: '离岗' });
  for (const argv of [
    [], ['promote', 'admin_one', '--confirm', 'db1'], ['grant'], ['grant', 'admin_one'],
    ['grant', 'Admin_One', '--confirm', 'db1'], ['grant', 'abc', '--confirm', 'db1'],
    ['grant', 'admin_one', '--target', 'db1'], ['grant', 'admin_one', '--confirm'],
    ['grant', 'admin_one', '--confirm', 'db1', '--reason', '   '],
    ['grant', 'admin_one', '--confirm', 'db1', '--reason', 'x'.repeat(201)],
  ]) assert.throws(() => parseArgs(argv), /用法|账号|confirm|reason|不支持/, argv.join(' '));
});

test('执行者身份如实记录脚本来源，非法字符退化为 unknown 而不是原样写入', () => {
  assert.equal(operatorIdentity('dev1', 'workstation'), 'script:dev1@workstation');
  assert.equal(operatorIdentity('bad name;drop', 'host'), 'script:unknown@host');
  assert.equal(operatorIdentity('', 'host'), 'script:unknown@host');
  assert.equal(operatorIdentity('dev1', 'bad host'), 'script:dev1@unknown');
  // 缺省取自运行环境，不猜测、不编造。
  const saved = { USERNAME: process.env.USERNAME, USER: process.env.USER };
  try {
    process.env.USERNAME = 'env_user'; process.env.USER = 'env_user';
    assert.equal(operatorIdentity(undefined, 'host'), 'script:env_user@host');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('执行者身份不超过审计列的宽度，超长输入不会让授权事务失败', () => {
  // 两段各自合法不代表拼起来放得下：48 + 32 + 分隔符会超过 VARCHAR(64)。
  for (const [user, host] of [['u'.repeat(48), 'h'.repeat(32)], ['u'.repeat(48), 'h'],
    ['u', 'h'.repeat(32)], ['u'.repeat(48), 'h'.repeat(32)]]) {
    const identity = operatorIdentity(user, host);
    assert.ok(Array.from(identity).length <= OPERATOR_MAX,
      `operator 超长：${identity.length} > ${OPERATOR_MAX}（user=${user.length}, host=${host.length}）`);
  }
  // 超长时优先保住系统用户，只截断主机名。
  const clamped = operatorIdentity('u'.repeat(48), 'h'.repeat(32));
  assert.ok(clamped.startsWith('script:' + 'u'.repeat(48) + '@'));
  assert.equal(clamped.length, OPERATOR_MAX);
});

/**
 * 事务替身必须真的回滚，否则「审计失败则整体回滚」会在一个从不回滚的假事务里假通过。
 * 与 test/users/admin-users.spec.ts 的替身保持同一套语义：失败时把状态还原到事务开始前。
 */
function fakePrisma(user, { failAudit = false } = {}) {
  let state = { user, audits: [], sessionRevokes: [], updates: [] };
  const snapshot = () => structuredClone(state);
  const tx = () => ({
    user: {
      findUnique: async () => state.user,
      update: async ({ data }) => { state.updates.push(data); state.user = { ...state.user, ...data }; return data; },
    },
    authSession: { updateMany: async ({ data }) => { state.sessionRevokes.push(data); return { count: 1 }; } },
    adminRoleAudit: { create: async ({ data }) => {
      if (failAudit) throw new Error('audit-unavailable');
      state.audits.push(data); return data;
    } },
  });
  const fake = {
    prisma: { $transaction: async (work) => {
      const before = snapshot();
      try { return await work(tx()); }
      catch (error) { state = before; throw error; }
    } },
    get audits() { return state.audits; },
    get sessionRevokes() { return state.sessionRevokes; },
    get updates() { return state.updates; },
    get user() { return state.user; },
  };
  return fake;
}

const base = { account: 'admin_one', operator: 'script:dev@host', reason: '轮换', makeId: () => 'a'.repeat(32),
  now: () => new Date('2026-11-27T00:00:00Z') };

test('授予写入审计且不动安全版本与既有会话', async () => {
  const fake = fakePrisma({ id: 'u1', role: 'user', securityVersion: 3 });
  const result = await changeRole({ ...base, ...fake, operation: 'grant' });
  assert.deepEqual(result, { outcome: 'granted', userId: 'u1', role: 'admin', securityVersion: 3 });
  assert.deepEqual(fake.updates, [{ role: 'admin' }]);
  assert.equal(fake.sessionRevokes.length, 0);
  assert.deepEqual(fake.audits[0], {
    id: 'a'.repeat(32), operator: 'script:dev@host', targetId: 'u1', targetAccount: 'admin_one',
    operation: 'grant', previousRole: 'user', role: 'admin', securityVersion: 3, reason: '轮换',
  });
});

test('收回递增安全版本、撤销全部会话并写入审计', async () => {
  const fake = fakePrisma({ id: 'u1', role: 'admin', securityVersion: 3 });
  const result = await changeRole({ ...base, ...fake, operation: 'revoke' });
  assert.deepEqual(result, { outcome: 'revoked', userId: 'u1', role: 'user', securityVersion: 4 });
  assert.deepEqual(fake.updates, [{ role: 'user', securityVersion: 4 }]);
  assert.equal(fake.sessionRevokes.length, 1);
  assert.ok(fake.sessionRevokes[0].revokedAt instanceof Date);
  assert.equal(fake.audits[0].previousRole, 'admin');
  assert.equal(fake.audits[0].role, 'user');
  assert.equal(fake.audits[0].securityVersion, 4);
});

test('角色已是目标值时不改数据也不写审计；账号不存在时明确失败', async () => {
  const same = fakePrisma({ id: 'u1', role: 'admin', securityVersion: 0 });
  assert.equal((await changeRole({ ...base, ...same, operation: 'grant' })).outcome, 'unchanged');
  assert.equal(same.audits.length, 0); assert.equal(same.updates.length, 0);
  const missing = fakePrisma(null);
  assert.equal((await changeRole({ ...base, ...missing, operation: 'revoke' })).outcome, 'missing');
  assert.equal(missing.audits.length, 0);
});

test('安全版本达到上限时拒绝收回，不写审计也不撤销会话', async () => {
  const fake = fakePrisma({ id: 'u1', role: 'admin', securityVersion: 2147483646 });
  await assert.rejects(() => changeRole({ ...base, ...fake, operation: 'revoke' }), /安全版本已达上限/);
  assert.equal(fake.audits.length, 0); assert.equal(fake.sessionRevokes.length, 0);
});

test('审计写入失败时整个事务回滚，不留下只改角色不写审计的状态', async () => {
  // 让**角色更新先成功**、审计写入再失败：这才是「部分成功」的真实形状。
  // 若事务替身不回滚，下面的 user 断言会看到 role 已经变成 admin，测试即失败。
  const fake = fakePrisma({ id: 'u1', role: 'user', securityVersion: 0 }, { failAudit: true });
  await assert.rejects(() => changeRole({ ...base, ...fake, operation: 'grant' }), /audit-unavailable/);
  assert.equal(fake.user.role, 'user', '角色更新必须随审计失败一起回滚');
  assert.equal(fake.updates.length, 0, '回滚后不应留下更新痕迹');
  assert.equal(fake.audits.length, 0);
});

test('收回时审计失败同样整体回滚：角色、安全版本与会话都不变', async () => {
  const fake = fakePrisma({ id: 'u1', role: 'admin', securityVersion: 3 }, { failAudit: true });
  await assert.rejects(() => changeRole({ ...base, ...fake, operation: 'revoke' }), /audit-unavailable/);
  assert.equal(fake.user.role, 'admin');
  assert.equal(fake.user.securityVersion, 3, '安全版本不能被推进');
  assert.equal(fake.sessionRevokes.length, 0, '会话不能被撤销');
});

test('结果文案与退出码互不混淆', () => {
  assert.match(formatOutcome({ outcome: 'granted' }), /已授予/);
  assert.match(formatOutcome({ outcome: 'revoked' }), /已收回/);
  assert.equal(exitCodeFor({ outcome: 'granted' }), 0);
  assert.equal(exitCodeFor({ outcome: 'revoked' }), 0);
  assert.equal(exitCodeFor({ outcome: 'unchanged' }), 0);
  assert.equal(exitCodeFor({ outcome: 'missing' }), 2);
  assert.equal(exitCodeFor({ outcome: 'bogus' }), 1);
  assert.throws(() => formatOutcome({ outcome: 'bogus' }), /结果未知/);
});

test('失败文案不回显连接串', () => {
  const message = formatFailure(new Error('connect mysql://root:pw@127.0.0.1:3306/db failed'));
  assert.ok(!message.includes('pw@127.0.0.1'));
  assert.match(message, /管理员角色变更失败/);
  assert.equal(TARGET_ROLE.grant, 'admin');
  assert.equal(TARGET_ROLE.revoke, 'user');
});
