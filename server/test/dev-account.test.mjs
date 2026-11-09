import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_ACCOUNT, BUILT_MODULES, assertTarget, readPassword, readPasswordFromEnv,
  assertBuilt, readStateConfig, initializeAccount, formatOutcome, exitCodeFor,
  formatFailure } from '../scripts/dev-account.mjs';

const script = fileURLToPath(new URL('../scripts/dev-account.mjs', import.meta.url));
const config = {
  NODE_ENV: 'development',
  DATABASE_URL: 'mysql://runtime:secret@127.0.0.1:3306/isolated_local_1',
  MIGRATION_DATABASE_URL: 'mysql://migration:secret@127.0.0.1:3306/isolated_local_1',
  SHADOW_DATABASE_URL: 'mysql://migration:secret@127.0.0.1:3306/isolated_shadow_1',
};

function fakePrisma(options = {}) {
  const users = new Map();
  if (options.existing) users.set(E2E_ACCOUNT, { id: 'existing-user-id', passwordHash: 'existing-hash' });
  const created = [];
  return {
    created,
    users,
    user: {
      async findUnique({ where }) {
        const row = users.get(where.account);
        return row ? { id: row.id } : null;
      },
      async create({ data }) {
        created.push(data);
        if (users.has(data.account) || options.conflict) {
          const error = new Error('duplicate');
          error.code = 'P2002';
          throw error;
        }
        users.set(data.account, { id: data.id, passwordHash: data.passwordHash });
        return { id: data.id };
      },
    },
  };
}

const hasher = { async hash(password) { return `scrypt$fixture$${password}`; } };
const makeId = () => 's'.repeat(32);

test('环境与目标库显式确认后才允许初始化', () => {
  const target = assertTarget({ nodeEnv: 'development', config, confirm: 'isolated_local_1' });
  assert.equal(target.database, 'isolated_local_1');
  assert.equal(target.databaseUrl, config.DATABASE_URL);
  assert.equal(assertTarget({ nodeEnv: 'test', config, confirm: 'isolated_local_1' }).database, 'isolated_local_1');
  const loopback = { ...config, DATABASE_URL: 'mysql://u:p@localhost:3307/isolated_local_2',
    MIGRATION_DATABASE_URL: 'mysql://u:p@localhost:3307/isolated_local_2',
    SHADOW_DATABASE_URL: 'mysql://u:p@localhost:3307/isolated_shadow_2' };
  assert.equal(assertTarget({ nodeEnv: 'development', config: loopback, confirm: 'isolated_local_2' }).database, 'isolated_local_2');
});

test('IPv6 回环放行，畸形库名编码被拒绝', () => {
  const ipv6 = { ...config, DATABASE_URL: 'mysql://u:p@[::1]:3306/isolated_local_1',
    MIGRATION_DATABASE_URL: 'mysql://u:p@[::1]:3306/isolated_local_1',
    SHADOW_DATABASE_URL: 'mysql://u:p@[::1]:3306/isolated_shadow_1' };
  assert.equal(assertTarget({ nodeEnv: 'development', config: ipv6, confirm: 'isolated_local_1' }).database, 'isolated_local_1');
  assert.throws(() => assertTarget({ nodeEnv: 'development',
    config: { ...config, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/%E0%A4%A' }, confirm: 'isolated_local_1' }), /编码非法/);
});

test('生产/演示环境、环境缺省、配置环境与库名不匹配都拒绝', () => {
  for (const change of [
    { nodeEnv: 'production' }, { nodeEnv: undefined }, { nodeEnv: '' },
    { confirm: 'another_db' }, { confirm: undefined },
    { config: { ...config, NODE_ENV: 'production' } },
  ]) {
    assert.throws(() => assertTarget({ nodeEnv: 'development', config, confirm: 'isolated_local_1', ...change }));
  }
});

test('库名确认一致但主机非回环的演示/生产库仍被拒绝', () => {
  const remote = 'mysql://u:p@db.example.com/prod_ledger';
  for (const field of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'SHADOW_DATABASE_URL']) {
    assert.throws(
      () => assertTarget({ nodeEnv: 'development', config: { ...config, [field]: remote },
        confirm: field === 'DATABASE_URL' ? 'prod_ledger' : 'isolated_local_1' }),
      /回环|生产\/演示库/,
    );
  }
});

test('配置不完整或非 mysql 连接串被拒绝', () => {
  for (const change of [
    { SHADOW_DATABASE_URL: undefined }, { MIGRATION_DATABASE_URL: 'not-mysql' },
    { DATABASE_URL: '' }, { DATABASE_URL: 'mysql://u:p@db.example.com/prod_ledger' },
  ]) {
    assert.throws(() => assertTarget({ nodeEnv: 'development', config: { ...config, ...change },
      confirm: 'isolated_local_1' }));
  }
});

test('密码来自受保护环境变量，缺失与非法值都被拒绝', () => {
  assert.equal(readPasswordFromEnv({ E2E_ACCOUNT_PASSWORD: 'Z7!kP2' }), 'Z7!kP2');
  assert.equal(readPasswordFromEnv({ E2E_ACCOUNT_PASSWORD: 'Z7!kP2\n' }), 'Z7!kP2');
  for (const source of [{}, { E2E_ACCOUNT_PASSWORD: '' }, { E2E_ACCOUNT_PASSWORD: 'short' },
    { E2E_ACCOUNT_PASSWORD: 'a\0b' }, { E2E_ACCOUNT_PASSWORD: 42 }]) {
    assert.throws(() => readPasswordFromEnv(source));
  }
});

test('产物清单完整，且缺任一项都失败关闭', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'campus-e2e-built-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.ok(BUILT_MODULES.length >= 5);
  assert.ok(BUILT_MODULES.includes('dist/app.module.js'));
  const write = (file) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
  };
  for (const file of BUILT_MODULES) write(file);
  assert.doesNotThrow(() => assertBuilt(root));
  for (const file of BUILT_MODULES) {
    rmSync(join(root, file));
    assert.throws(() => assertBuilt(root), /产物不完整/);
    write(file);
  }
});

test('隔离库配置正向读取与两类失败提示都真实', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'campus-e2e-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state.json');
  writeFileSync(state, JSON.stringify(config));
  assert.deepEqual(await readStateConfig(state), config);
  await assert.rejects(readStateConfig(join(root, 'absent.json')), /db:local/);
  writeFileSync(state, '{broken');
  await assert.rejects(readStateConfig(state), /无法解析/);
});

test('错误输出经统一脱敏，凭据不会进入终端', () => {
  const text = formatFailure(new Error(
    '连接 mysql://leakuser:leakpass@db.example.com/leakdb 失败，password=SuperSecret!2026',
  ));
  assert.match(text, /联调账号初始化失败/);
  assert.ok(!text.includes('leakpass'));
  assert.ok(!text.includes('SuperSecret!2026'));
  assert.match(text, /mysql:\/\/\*\*\*@/);
  assert.match(text, /password=\*\*\*/);
});

test('三种结果文案与退出码互不混淆，未知结果不能伪报成功', () => {
  assert.match(formatOutcome({ outcome: 'created' }), /已创建/);
  assert.match(formatOutcome({ outcome: 'exists' }), /已存在/);
  assert.match(formatOutcome({ outcome: 'conflict' }), /冲突/);
  assert.ok(!formatOutcome({ outcome: 'conflict' }).includes('已存在'));
  assert.equal(exitCodeFor({ outcome: 'created' }), 0);
  assert.equal(exitCodeFor({ outcome: 'exists' }), 0);
  assert.equal(exitCodeFor({ outcome: 'conflict' }), 2);
  assert.equal(exitCodeFor({ outcome: 'unknown' }), 1);
  assert.throws(() => formatOutcome({ outcome: 'unknown' }), /不能伪报成功/);
});

test('入口级黑盒：不读取本机 .env，前置防护按序执行且不泄漏凭据', (t) => {
  const isolated = mkdtempSync(join(tmpdir(), 'campus-e2e-isolated-'));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  const decoy = join(isolated, 'decoy.env');
  writeFileSync(decoy, 'E2E_ACCOUNT_PASSWORD=DecoySecret!2026\n');
  const absent = join(isolated, 'absent.env');
  const env = { ...process.env, NODE_ENV: 'development',
    E2E_ACCOUNT_PASSWORD: 'SuperSecret!2026',
    DATABASE_URL: 'mysql://leakuser:leakpass@db.example.com/leakdb' };
  const leaks = ['SuperSecret!2026', 'leakuser', 'leakpass', 'leakdb', 'DecoySecret!2026'];
  const run = (args, { dotenvPath = absent, withoutPassword = false } = {}) => {
    const childEnv = { ...env, DOTENV_CONFIG_PATH: dotenvPath };
    if (withoutPassword) delete childEnv.E2E_ACCOUNT_PASSWORD;
    return spawnSync(process.execPath,
      ['--experimental-strip-types', script, ...args],
      { cwd: isolated, env: childEnv, encoding: 'utf8' });
  };
  const cases = [
    // 即使本机 .env 含密码，argv 校验也不读取它。
    { args: [], hint: /用法/, options: { dotenvPath: decoy } },
    { args: ['--confirm', 'isolated_local_1'], hint: /缺少 E2E_ACCOUNT_PASSWORD/, options: { withoutPassword: true } },
    // state 文件与 dist 在本机可能存在，覆盖前置链所有可达终点。
    { args: ['--confirm', 'isolated_local_1'],
      hint: /产物不完整|db:local|目标库确认不一致|隔离库操作失败/, options: {} },
  ];
  for (const item of cases) {
    const result = run(item.args, item.options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, item.hint);
    assert.ok(!result.stderr.includes('用法') || item.hint.test('用法'));
    for (const leak of leaks) assert.ok(!result.stderr.includes(leak), `泄露了 ${leak}`);
  }
});

test('密码只去掉末尾换行，弱口令、控制字符与越界长度被拒绝', () => {
  assert.equal(readPassword('Z7!kP2\n'), 'Z7!kP2');
  assert.equal(readPassword('Z7!kP2\r\n'), 'Z7!kP2');
  assert.equal(readPassword(' xYz! '), ' xYz! ');
  for (const raw of ['short', 'a'.repeat(129), 'abc\ndef', 'abc\0def', '🔐'.repeat(6) + '\nmore', 123, undefined]) {
    assert.throws(() => readPassword(raw));
  }
});

test('新建只写真实普通用户，使用服务端 ID 与既有哈希，不产生联系方式或越权字段', async () => {
  const prisma = fakePrisma();
  const result = await initializeAccount({ prisma, hasher, makeId, password: 'Z7!kP2' });
  assert.equal(result.outcome, 'created');
  assert.equal(result.userId, 's'.repeat(32));
  assert.deepEqual(Object.keys(prisma.created[0]).sort(), ['account', 'id', 'passwordHash']);
  assert.equal(prisma.created[0].account, E2E_ACCOUNT);
  assert.equal(prisma.created[0].passwordHash, 'scrypt$fixture$Z7!kP2');
});

test('重复执行不重复建号、不重置密码、不覆盖已有数据', async () => {
  const prisma = fakePrisma({ existing: true });
  const result = await initializeAccount({ prisma, hasher, makeId, password: 'New9!pwd' });
  assert.equal(result.outcome, 'exists');
  assert.equal(result.userId, 'existing-user-id');
  assert.equal(prisma.created.length, 0);
  assert.equal(prisma.users.get(E2E_ACCOUNT).passwordHash, 'existing-hash');
  const twice = await initializeAccount({ prisma, hasher, makeId, password: 'New9!pwd' });
  assert.equal(twice.outcome, 'exists');
  assert.equal(prisma.users.size, 1);
});

test('并发账号冲突给出明确结果，不静默重置或报错成功', async () => {
  const prisma = fakePrisma({ conflict: true });
  const result = await initializeAccount({ prisma, hasher, makeId, password: 'Z7!kP2' });
  assert.equal(result.outcome, 'conflict');
  assert.equal(result.userId, undefined);
  assert.equal(prisma.users.size, 0);
});

test('非唯一约束的数据库错误原样抛出，不能伪报成功', async () => {
  const prisma = fakePrisma();
  prisma.user.create = async () => { throw new Error('database unavailable'); };
  await assert.rejects(initializeAccount({ prisma, hasher, makeId, password: 'Z7!kP2' }), /database unavailable/);
});
