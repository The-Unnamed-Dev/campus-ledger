import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, migrate } from '../../scripts/db/command.mjs';
import { startInstance } from '../../scripts/db/instance.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261112120000_import_merchant_alias';
const stable = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);

export async function importAliasMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-import-alias-ddl-'));
  const source = join(root, 'prisma/migrations'), target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts'), candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  assert.equal(steps.length, 3);
  try {
    await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      if (name !== migration) await cp(join(source, name), join(target, name), { recursive: true });
    }
    for (const boundary of [0, 1, 2, 3]) {
      await check(boundary === 0 ? '别名迁移：带既有账号、会话、账目和审阅数据升级，旧写入兼容，重复部署不变'
        : `别名迁移：第 ${boundary} 条 DDL 后失败，拒绝盲重试并向前恢复`, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        assert.equal((await run()).code, 0);
        const fixture = await seedLedgerHistory(instance, db), batch = ledgerId(), entry = ledgerId();
        await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,1230,'expense',?,'2026-11-01',?,?)`, [entry, fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        await instance.query(db, `INSERT INTO import_batches(id,user_id,state,version,created_at,expires_at,summary)
          VALUES (?,?,'preview_ready',2,?,?,?)`, [batch, fixture.userId, fixture.now, new Date('2099-01-01Z'), JSON.stringify({ stagingVersion: 2 })]);
        await instance.query(db, `INSERT INTO import_rows(batch_id,user_id,ordinal,data,corrections,decision)
          VALUES (?,?,0,?,?,'include')`, [batch, fixture.userId, JSON.stringify({ kind: 'ready' }), JSON.stringify({ merchant: '已有修正' })]);
        await instance.query(db, `INSERT INTO import_operations(user_id,operation,key_hash,fingerprint,batch_id,result_version)
          VALUES (?,'row_update',?,?,?,2)`, [fixture.userId, 'a'.repeat(64), 'b'.repeat(64), batch]);
        const originalHistory = await snapshotLedgerHistory(instance, db);
        const snapshot = async () => stable({
          ledger: await instance.query(db, 'SELECT * FROM ledger_entries'),
          batches: await instance.query(db, 'SELECT * FROM import_batches'),
          rows: await instance.query(db, 'SELECT batch_id,user_id,ordinal,data,corrections,decision FROM import_rows'),
          operations: await instance.query(db, 'SELECT user_id,operation,key_hash,fingerprint,batch_id,result_version FROM import_operations'),
        });
        const before = await snapshot();
        await mkdir(dirname(candidate));
        try {
          await writeFile(candidate, boundary === 0 ? sql : steps.slice(0, boundary).join(';\n') + ';\nINVALID_ALIAS_DDL;\n' + steps.slice(boundary).join(';\n'));
          const result = await run();
          if (boundary === 0) assert.equal(result.code, 0, result.output);
          else {
            assert.notEqual(result.code, 0);
            const columns = await instance.query(db, "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_rows' AND COLUMN_NAME='alias_key'", [db]);
            const operations = await instance.query(db, "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_operations' AND COLUMN_NAME='alias_outcome'", [db]);
            const tables = await instance.query(db, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_merchant_aliases'", [db]);
            assert.equal(columns.length, 1); assert.equal(operations.length, boundary >= 2 ? 1 : 0); assert.equal(tables.length, boundary === 3 ? 1 : 0);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            for (const statement of steps.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0);
          }
          assert.equal(await snapshot(), before); assert.equal(await snapshotLedgerHistory(instance, db), originalHistory);
          const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0); assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
          assert.deepEqual(await instance.query(db, 'SELECT alias_key,alias_merchant,alias_version FROM import_rows'), [{ alias_key: null, alias_merchant: null, alias_version: null }]);
          assert.deepEqual(await instance.query(db, 'SELECT alias_outcome,alias_version FROM import_operations'), [{ alias_outcome: null, alias_version: null }]);
          // Actual SQL shape used by the old service still writes after the additive migration.
          await instance.query(db, 'INSERT INTO import_rows(batch_id,user_id,ordinal,data) VALUES (?,?,1,?)', [batch, fixture.userId, '{}']);
          await assert.rejects(instance.query(db, 'UPDATE import_operations SET alias_version=1'), (error) => error.errno === 3819);
          await assert.rejects(instance.query(db, "UPDATE import_operations SET alias_outcome='created'"), (error) => error.errno === 3819);
          await assert.rejects(instance.query(db, "UPDATE import_rows SET alias_merchant='不完整快照' WHERE ordinal=1"), (error) => error.errno === 3819);
          await instance.query(db, `INSERT INTO import_merchant_aliases(user_id,source_type,alias_key,merchant,version,created_at,updated_at)
            VALUES (?,'wechat',?,'测试别名',1,NOW(3),NOW(3))`, [fixture.userId, 'c'.repeat(64)]);
          await assert.rejects(instance.query(db, 'UPDATE import_merchant_aliases SET version=0'), (error) => error.errno === 3819);
          await assert.rejects(instance.query(db, "UPDATE import_merchant_aliases SET merchant=''"), (error) => error.errno === 3819);
          await assert.rejects(instance.query(db, `INSERT INTO import_merchant_aliases(user_id,source_type,alias_key,merchant,version,created_at,updated_at)
            VALUES (?,'wechat',?,'重复',1,NOW(3),NOW(3))`, [fixture.userId, 'c'.repeat(64)]), (error) => error.errno === 1062);
        } finally {
          assert.equal(dirname(dirname(candidate)), target);
          await rm(dirname(candidate), { recursive: true, force: true, maxRetries: 5 });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-import-alias-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Also permit rerunning this migration's failure boundaries without rerunning unrelated business suites.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let instance;
  try {
    const root = fileURLToPath(new URL('../../', import.meta.url)), base = resolve(root, 'test/migration');
    instance = await startInstance();
    await importAliasMigrationChecks({ root, base, instance, check: async (name, run) => { await run(); console.log(`PASS ${name}`); } });
  } catch {
    console.error('FAIL 别名迁移专项检查；保留失败状态，不输出原始驱动异常'); process.exitCode = 1;
  } finally { await instance?.dispose(); }
}
