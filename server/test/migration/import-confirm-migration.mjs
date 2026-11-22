import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate } from '../../scripts/db/command.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261111120000_import_confirm_receipt';
/** Verify additive deployment on real existing data and recovery after the atomic DDL was committed. */
export async function importConfirmMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-confirm-ddl-'));
  const source = join(root, 'prisma/migrations'), target = join(scratch, 'migrations');
  const config = join(scratch, 'prisma.config.ts'), candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  try {
    await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) if (name === 'migration_lock.toml' || name < migration) {
      await cp(join(source, name), join(target, name), { recursive: true });
    }
    for (const failAfterDdl of [false, true]) await check(failAfterDdl
      ? '确认回执迁移：DDL 已提交后失败，核对结构并向前恢复'
      : '确认回执迁移：保留已有数据、旧写法兼容及重复部署', async () => {
      const db = await instance.createDatabase(), env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
      const run = () => migrate({ root, config, env });
      assert.equal((await run()).code, 0);
      const fixture = await seedLedgerHistory(instance, db), batchId = ledgerId();
      await instance.query(db, `INSERT INTO import_batches(id,user_id,state,version,created_at,expires_at)
        VALUES (?,?,'preview_ready',1,?,?)`, [batchId, fixture.userId, fixture.now, new Date('2099-01-01Z')]);
      const operation = [fixture.userId, 'upload', 'a'.repeat(64), 'b'.repeat(64), batchId];
      await instance.query(db, 'INSERT INTO import_operations(user_id,operation,key_hash,fingerprint,batch_id,result_version) VALUES (?,?,?,?,?,1)', operation);
      const before = await snapshotLedgerHistory(instance, db);
      await mkdir(dirname(candidate));
      try {
        await writeFile(candidate, failAfterDdl ? `${sql}\nINVALID_CONFIRM_DDL;\n` : sql);
        const first = await run();
        if (failAfterDdl) {
          assert.notEqual(first.code, 0);
          await assertFailedHistoryBlocksDeploy(instance, db, run);
          const columns = await instance.query(db, "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_operations' AND COLUMN_NAME IN ('receipt','request_fingerprint','receipt_expires_at')", [db]);
          assert.equal(columns.length, 3);
          await writeFile(candidate, sql);
          const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
            'migrate', 'resolve', '--applied', migration, '--config', config],
          { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
          assert.equal(resolved.code, 0, resolved.output);
        } else assert.equal(first.code, 0, first.output);
        assert.equal(await snapshotLedgerHistory(instance, db), before);
        const old = await instance.query(db, 'SELECT receipt,request_fingerprint,receipt_expires_at FROM import_operations WHERE user_id=?', [fixture.userId]);
        assert.equal(old.length, 1); assert.equal(old[0].receipt, null); assert.equal(old[0].request_fingerprint, null); assert.equal(old[0].receipt_expires_at, null);
        // A previous service still inserts its original shape after migration.
        await instance.query(db, 'INSERT INTO import_operations(user_id,operation,key_hash,fingerprint,batch_id,result_version) VALUES (?,?,?,?,?,1)',
          [fixture.userId, 'cancel', 'c'.repeat(64), 'd'.repeat(64), batchId]);
        const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
        assert.equal((await run()).code, 0);
        assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
      } finally { await rm(dirname(candidate), { recursive: true, force: true }); }
    });
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-confirm-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
