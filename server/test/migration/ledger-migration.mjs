import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate } from '../../scripts/db/command.mjs';
import { ledgerId, oldLedgerMigrations, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

export async function ledgerMigrationChecks({ root, base, instance, check }) {
  const source = join(root, 'prisma/migrations');
  const scratch = await mkdtemp(join(base, '.work-ledger-ddl-'));
  try {
    const names = await oldLedgerMigrations(root, scratch);
    assert.equal(names.length, 3);
    const envFor = (db) => {
      const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
      delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
      return env;
    };
    const run = (db) => migrate({ root, config: join(scratch, 'prisma.config.ts'), env: envFor(db) });
    await check('记账首次升级保全既有用户、联系、会话、挑战、认证回执、分类和资料，重复部署历史不变', async () => {
      const db = await instance.createDatabase();
      assert.equal((await run(db)).code, 0); await seedLedgerHistory(instance, db);
      const before = await snapshotLedgerHistory(instance, db);
      for (const name of names) await cp(join(source, name), join(scratch, 'migrations', name), { recursive: true });
      assert.equal((await run(db)).code, 0);
      assert.equal(await snapshotLedgerHistory(instance, db), before);
      const history = await instance.query(db, 'SELECT migration_name,checksum,finished_at FROM _prisma_migrations ORDER BY migration_name');
      assert.equal((await run(db)).code, 0);
      assert.deepEqual(await instance.query(db, 'SELECT migration_name,checksum,finished_at FROM _prisma_migrations ORDER BY migration_name'), history);
      assert.equal(await snapshotLedgerHistory(instance, db), before);
      for (const name of names) await rm(join(scratch, 'migrations', name), { recursive: true });
    });

    for (const name of names) {
      const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
      const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
      // Each atomic DDL is a risk boundary, including a failed final acknowledgement.
      for (let boundary = 1; boundary <= statements.length; boundary++) {
        await check(`${name} 第 ${boundary} 条原子 DDL 后失败：核对结构、数据保全、向前恢复`, async () => {
          const db = await instance.createDatabase();
          for (const earlier of names.filter((value) => value < name)) await cp(join(source, earlier), join(scratch, 'migrations', earlier), { recursive: true });
          assert.equal((await run(db)).code, 0);
          const fixture = await seedLedgerHistory(instance, db);
          if (name.endsWith('_ledger_fk_no_cascade')) {
            await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
              VALUES (?,?,1,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
          }
          let mutationEntryId;
          if (name.endsWith('_ledger_mutations')) {
            mutationEntryId = ledgerId();
            await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,occurred_on,created_at,updated_at)
              VALUES (?,?,500,'expense','2026-11-01',?,?)`, [mutationEntryId, fixture.userId, fixture.now, fixture.now]);
            await instance.query(db, `INSERT INTO ledger_audits(id,entry_id,user_id,operation,source,created_at)
              VALUES (?,?,?,?,?,?)`, [ledgerId(), mutationEntryId, fixture.userId, 'create', 'manual', fixture.now]);
            await instance.query(db, `INSERT INTO ledger_requests(id,user_id,operation,key_hash,fingerprint,state,owner_token,lease_until,entry_id,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`, [ledgerId(), fixture.userId, 'create_ledger_entry', 'e'.repeat(64), 'f'.repeat(64), 'succeeded', ledgerId(), fixture.now, mutationEntryId, fixture.now]);
          }
          const before = await snapshotLedgerHistory(instance, db);
          const entriesBefore = name.endsWith('_ledger_fk_no_cascade') ? await instance.query(db, 'SELECT * FROM ledger_entries') : [];
          const mutationEntriesBefore = name.endsWith('_ledger_mutations') ? await instance.query(db, 'SELECT * FROM ledger_entries') : [];
          const mutationAuditsBefore = name.endsWith('_ledger_mutations') ? await instance.query(db, 'SELECT * FROM ledger_audits') : [];
          const mutationRequestsBefore = name.endsWith('_ledger_mutations') ? await instance.query(db, 'SELECT * FROM ledger_requests') : [];
          await mkdir(join(scratch, 'migrations', name));
          const file = join(scratch, 'migrations', name, 'migration.sql');
          await writeFile(file, statements.slice(0, boundary).join(';\n') + ';\nINVALID_LEDGER_DDL;\n' + statements.slice(boundary).join(';\n') + ';\n');
          const interrupted = await run(db);
          assert.notEqual(interrupted.code, 0, '故障注入迁移不应成功');
          // A timeout or lock failure before Prisma starts is not the injected SQL error.
          const expectedFailure = `迁移=${name}；Prisma=P3018；数据库错误码=1064`;
          const diagnostic = interrupted.output.startsWith('迁移失败；') ? interrupted.output : '未取得 Prisma SQL 诊断';
          assert.ok(interrupted.output.includes(expectedFailure),
            `故障注入未到达预期 SQL 错误；退出码=${interrupted.code}；超时=${interrupted.timedOut}；${diagnostic}`);
          const failed = await instance.query(db, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]);
          assert.equal(failed.length, 1); assert.equal(failed[0].finished_at, null); assert.equal(failed[0].rolled_back_at, null);
          assert.equal(await snapshotLedgerHistory(instance, db), before);
          await assertFailedHistoryBlocksDeploy(instance, db, () => run(db));
          if (name.endsWith('_ledger_fk_no_cascade')) {
            const foreignKeys = await instance.query(db, "SELECT CONSTRAINT_NAME,UPDATE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME IN ('ledger_entries','ledger_requests','ledger_audits')", [db]);
            assert.equal(foreignKeys.length, 6);
            assert.equal(foreignKeys.filter((row) => row.UPDATE_RULE === 'RESTRICT').length, boundary * 2);
            await assert.rejects(instance.query(db, "UPDATE categories SET direction='income' WHERE id=?", [fixture.categoryId]), (error) => error.errno === 1451);
            assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), entriesBefore);
          }
          // Explicitly verified roll-forward: preserve data and failed history,
          // complete only the remaining reviewed statements, then resolve applied.
          for (const statement of statements.slice(boundary)) await instance.query(db, statement);
          await writeFile(file, sql);
          if (name.endsWith('_ledger_mutations')) {
            // Verify #49 topology after full migration completes.
            const tombstoneCols = await instance.query(db, "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='ledger_tombstones' ORDER BY ORDINAL_POSITION", [db]);
            assert.ok(tombstoneCols.some((col) => col.COLUMN_NAME === 'original_entry_id'), 'tombstone missing original_entry_id');
            const tombstoneFks = await instance.query(db, "SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME IN ('ledger_audits','ledger_requests') AND CONSTRAINT_NAME LIKE '%tombstone%'", [db]);
            assert.equal(tombstoneFks.length, 2, 'audits and requests should each have one tombstone FK');
            const checks = await instance.query(db, "SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=? AND TABLE_NAME='ledger_audits' AND CONSTRAINT_TYPE='CHECK'", [db]);
            assert.ok(checks.length > 0, 'ledger_audits missing object_required CHECK constraint');
            // Verify CHECK (XOR) prevents double-null audit
            await assert.rejects(instance.query(db, "INSERT INTO ledger_audits(id,user_id,operation,source,created_at) VALUES (?,?,'create','manual',?)", [ledgerId(), fixture.userId, fixture.now]), (error) => error.errno === 3819);
            // Verify CHECK (XOR) prevents double-non-null audit (same entry_id AND tombstone_id)
            const dummyTombstoneId = ledgerId();
            await instance.query(db, 'INSERT INTO ledger_tombstones(id,user_id,original_entry_id,deleted_at) VALUES (?,?,?,?)', [dummyTombstoneId, fixture.userId, mutationEntryId, fixture.now]);
            await assert.rejects(
              instance.query(db, "INSERT INTO ledger_audits(id,entry_id,tombstone_id,user_id,operation,source,created_at) VALUES (?,?,?,?,'create','manual',?)", [ledgerId(), mutationEntryId, dummyTombstoneId, fixture.userId, fixture.now]),
              (error) => error.errno === 3819,
            );
            // Verify existing ledger data survived migration unchanged.
            // Migration adds merchant to entries and tombstone_id/result_version to audits/requests —
            // project those new columns out of the after-snapshot before comparing.
            const omit = (keys, rows) => rows.map((row) => { const r = { ...row }; for (const k of keys) delete r[k]; return r; });
            assert.deepEqual(omit(['merchant'], await instance.query(db, 'SELECT * FROM ledger_entries')), mutationEntriesBefore);
            assert.deepEqual(omit(['tombstone_id'], await instance.query(db, 'SELECT * FROM ledger_audits')), mutationAuditsBefore);
            assert.deepEqual(omit(['tombstone_id', 'result_version'], await instance.query(db, 'SELECT * FROM ledger_requests')), mutationRequestsBefore);
            // Verify new columns defaulted correctly on existing rows.
            const entriesAfter = await instance.query(db, 'SELECT * FROM ledger_entries');
            assert.ok(entriesAfter.every((r) => r.merchant === null), 'existing entries should have merchant=null after migration');
            const auditsAfter = await instance.query(db, 'SELECT * FROM ledger_audits');
            assert.ok(auditsAfter.every((r) => r.tombstone_id === null), 'existing audits should have tombstone_id=null after migration');
            const requestsAfter = await instance.query(db, 'SELECT * FROM ledger_requests');
            assert.ok(requestsAfter.every((r) => r.tombstone_id === null && r.result_version === null), 'existing requests should have tombstone_id=result_version=null after migration');
          } else {
            assert.equal((await instance.query(db, "SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME IN ('ledger_entries','ledger_requests','ledger_audits')", [db])).length, 6);
          }
          const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'resolve', '--applied', name, '--config', join(scratch, 'prisma.config.ts')],
            { cwd: root, env: envFor(db), timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
          assert.equal(resolved.code, 0, '人工核对后 resolve applied 失败');
          assert.equal((await run(db)).code, 0);
          assert.equal(await snapshotLedgerHistory(instance, db), before);
          const applied = await instance.query(db, 'SELECT checksum,finished_at FROM _prisma_migrations WHERE migration_name=? AND finished_at IS NOT NULL AND rolled_back_at IS NULL', [name]);
          assert.equal(applied.length, 1); assert.equal(applied[0].checksum, createHash('sha256').update(sql).digest('hex'));
          if (name.endsWith('_ledger_fk_no_cascade')) assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), entriesBefore);
          for (const value of names) await rm(join(scratch, 'migrations', value), { recursive: true, force: true });
        });
      }
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-ledger-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
