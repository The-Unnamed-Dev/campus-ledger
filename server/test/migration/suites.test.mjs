import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { oldLedgerMigrations } from './ledger-fixture.mjs';
import { integrationTimeoutMs, selectSuites } from './suites.mjs';

test('隔离库重放默认允许 180 秒，保留显式短预算并拒绝非法配置', () => {
  assert.equal(integrationTimeoutMs({}), 180000);
  assert.equal(integrationTimeoutMs({ MIGRATION_TIMEOUT_MS: '1500' }), 1500);
  assert.equal(integrationTimeoutMs({ MIGRATION_TIMEOUT_MS: '300000' }), 300000);
  for (const value of ['', '0', '300001', 'NaN']) {
    assert.throws(() => integrationTimeoutMs({ MIGRATION_TIMEOUT_MS: value }), /超时/);
  }
});

test('轻量入口只选择基础迁移和外部实例清理', () => {
  assert.deepEqual(selectSuites(['--light']), new Set(['migration', 'lifecycle']));
});

test('定向入口可同时选择业务与生命周期组', () => {
  assert.deepEqual(selectSuites(['--groups', 'budget', 'import', 'lifecycle', 'budget']),
    new Set(['budget', 'import', 'lifecycle']));
});

test('定向入口拒绝空选和未知组，不回退为全量', () => {
  for (const args of [['--groups'], ['--groups', 'budget', 'typo'], ['--light', 'budget']]) {
    assert.throws(() => selectSuites(args), /请选择有效的数据库测试组/);
  }
});

test('记账升级夹具只复制所需基线，不因后续业务迁移增长', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cl-ledger-fixture-test-'));
  const scratch = join(root, 'scratch');
  const source = join(root, 'prisma', 'migrations');
  const baseline = [
    '20261102013710_account_foundation', '20261103075455_category_foundation',
    '20261103173500_user_profiles', '20261104030000_category_mutations',
    '20261112120000_profile_nickname',
  ];
  const ledger = ['20261103120000_ledger_foundation', '20261103123000_ledger_fk_no_cascade', '20261105120000_ledger_mutations'];
  const unrelated = ['20261108100000_budget_settings', '20261108120000_import_preview',
    '20261113120000_issue51_prd_fields', '20261122100000_ledger_installments', '20990101000000_future_feature'];
  try {
    await mkdir(scratch);
    await mkdir(join(root, 'test', 'migration', 'fixtures'), { recursive: true });
    for (const name of [...baseline, ...ledger, ...unrelated]) {
      await mkdir(join(source, name), { recursive: true });
      await writeFile(join(source, name, 'migration.sql'), '-- fixture');
    }
    await writeFile(join(root, 'test', 'migration', 'fixtures', 'prisma.config.ts'), '');
    await writeFile(join(root, 'prisma', 'schema.prisma'), '');
    await writeFile(join(source, 'migration_lock.toml'), '');

    assert.deepEqual(await oldLedgerMigrations(root, scratch), ledger);
    assert.deepEqual((await readdir(join(scratch, 'migrations'))).sort(), [...baseline, 'migration_lock.toml'].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
