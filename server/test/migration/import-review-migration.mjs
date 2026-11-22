import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261110120000_import_review';
const stable = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
const REVIEW_COLUMNS = ['source_key', 'duplicate', 'duplicate_of', 'duplicate_override', 'decision', 'corrections'];

/** #66: additive review columns and source evidence over a database already holding #65 import batches. */
export async function importReviewMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-import-review-ddl-'));
  const source = join(root, 'prisma/migrations');
  const config = join(scratch, 'prisma.config.ts');
  const target = join(scratch, 'migrations');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const structure = async (db) => ({
    columns: (await instance.query(db, `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_rows'
      AND COLUMN_NAME IN (${REVIEW_COLUMNS.map(() => '?').join(',')})`, [db, ...REVIEW_COLUMNS])).length,
    evidence: (await instance.query(db, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_source_evidences'", [db])).length,
  });
  try {
    await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < migration) await cp(join(source, name), join(target, name), { recursive: true });
    }
    assert.equal(steps.length, 2);
    for (const boundary of [0, ...steps.map((_, index) => index + 1)]) {
      const name = boundary === 0 ? '导入审阅迁移：带既有账户、账目及 #65 预览批次升级，旧行保持不可审阅，重复部署不变'
        : `导入审阅迁移：第 ${boundary} 条 DDL 后失败，核对实际结构并向前恢复`;
      await check(name, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const baseline = await run();
        assert.equal(baseline.code, 0, baseline.output);
        const fixture = await seedLedgerHistory(instance, db);
        const entryId = ledgerId(), batchId = ledgerId();
        await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [entryId, fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        // A batch staged by the #65 service before this migration.
        await instance.query(db, `INSERT INTO import_batches(id,user_id,state,version,created_at,expires_at,summary)
          VALUES (?,?,'preview_ready',1,?,?,?)`, [batchId, fixture.userId, fixture.now, new Date('2099-01-01Z'), JSON.stringify({ total: 2, stagingVersion: 1 })]);
        for (const ordinal of [0, 1]) await instance.query(db, 'INSERT INTO import_rows(batch_id,user_id,ordinal,data) VALUES (?,?,?,?)',
          [batchId, fixture.userId, ordinal, JSON.stringify({ kind: 'ready', source: { sheet: '账单', row: ordinal + 2 } })]);
        await instance.query(db, `INSERT INTO import_operations(user_id,operation,key_hash,fingerprint,batch_id,result_version) VALUES (?,?,?,?,?,1)`,
          [fixture.userId, 'upload', 'a'.repeat(64), 'b'.repeat(64), batchId]);
        const previous = await snapshotLedgerHistory(instance, db);
        const before = stable({
          ledger: await instance.query(db, 'SELECT * FROM ledger_entries'),
          batches: await instance.query(db, 'SELECT * FROM import_batches'),
          rows: await instance.query(db, 'SELECT batch_id,user_id,ordinal,data FROM import_rows ORDER BY ordinal'),
          operations: await instance.query(db, 'SELECT * FROM import_operations'),
        });
        assert.deepEqual(await structure(db), { columns: 0, evidence: 0 });
        await mkdir(dirname(candidate));
        try {
          const partial = steps.slice(0, boundary).join(';\n') + ';\nINVALID_IMPORT_REVIEW_DDL;\n' + steps.slice(boundary).join(';\n');
          await writeFile(candidate, boundary === 0 ? sql : partial);
          const result = await run();
          if (boundary === 0) assert.equal(result.code, 0, result.output);
          else {
            assert.notEqual(result.code, 0);
            assert.deepEqual(await structure(db), { columns: REVIEW_COLUMNS.length, evidence: boundary === 2 ? 1 : 0 });
            const failed = await instance.query(db, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [migration]);
            assert.equal(failed.length, 1); assert.equal(failed[0].finished_at, null); assert.equal(failed[0].rolled_back_at, null);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            // The operator inspects the applied DDL, then executes only the remaining reviewed statements.
            for (const statement of steps.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0);
          }
          assert.deepEqual(await structure(db), { columns: REVIEW_COLUMNS.length, evidence: 1 });
          const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
          assert.equal(await snapshotLedgerHistory(instance, db), previous);
          assert.equal(stable({
            ledger: await instance.query(db, 'SELECT * FROM ledger_entries'),
            batches: await instance.query(db, 'SELECT * FROM import_batches'),
            rows: await instance.query(db, 'SELECT batch_id,user_id,ordinal,data FROM import_rows ORDER BY ordinal'),
            operations: await instance.query(db, 'SELECT * FROM import_operations'),
          }), before);
          // Existing rows are not rewritten: no review state, so the new service treats the batch as not reviewable.
          const review = await instance.query(db, 'SELECT source_key,duplicate,duplicate_of,duplicate_override,decision,corrections FROM import_rows');
          assert.ok(review.every((row) => row.source_key === null && row.duplicate === null && row.duplicate_of === null
            && Number(row.duplicate_override) === 0 && row.decision === null && row.corrections === null));
          // The #65 service keeps writing its row shape after the migration.
          await instance.query(db, 'INSERT INTO import_rows(batch_id,user_id,ordinal,data) VALUES (?,?,2,?)', [batchId, fixture.userId, '{}']);
          await assert.rejects(instance.query(db, "UPDATE import_rows SET decision='maybe' WHERE ordinal=2"), (error) => error.errno === 3819);
          await assert.rejects(instance.query(db, "UPDATE import_rows SET duplicate='other' WHERE ordinal=2"), (error) => error.errno === 3819);
          const evidence = (occurrence, override, entry = ledgerId(), previous = occurrence > 0 ? occurrence - 1 : null) => instance.query(db,
            `INSERT INTO import_source_evidences (id,user_id,source_type,source_key,occurrence,previous_occurrence,entry_id,batch_id,override,created_at)
            VALUES (?,?,'wechat',?,?,?,?,?,?,NOW(3))`, [ledgerId(), fixture.userId, 'c'.repeat(64), occurrence, previous, entry, batchId, override]);
          await assert.rejects(evidence(1, true), (error) => error.errno === 1452);
          await evidence(0, false, entryId);
          await assert.rejects(evidence(0, false), (error) => error.errno === 1062);
          await assert.rejects(evidence(0, true), (error) => error.errno === 1062);
          await assert.rejects(evidence(1, false), (error) => error.errno === 3819);
          await assert.rejects(evidence(1, true, ledgerId(), null), (error) => error.errno === 3819);
          await evidence(1, true);
          // Evidence never blocks or follows ledger deletion.
          await instance.query(db, 'DELETE FROM ledger_entries WHERE id=?', [entryId]);
          assert.equal((await instance.query(db, 'SELECT COUNT(*) AS n FROM import_source_evidences'))[0].n, 2n);
          const shadow = await instance.createDatabase();
          const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
          assert.equal(diff.code, 0, diff.output);
        } finally {
          assert.equal(dirname(dirname(candidate)), target);
          await rm(dirname(candidate), { recursive: true, force: true, maxRetries: 5 });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-import-review-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
