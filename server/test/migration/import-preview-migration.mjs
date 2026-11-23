import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261108120000_import_preview';

export async function importPreviewMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-import-ddl-'));
  const source = join(root, 'prisma/migrations');
  const config = join(scratch, 'prisma.config.ts');
  const target = join(scratch, 'migrations');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const checkTables = (db) => instance.query(db,
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ('import_batches','import_rows','import_operations') ORDER BY TABLE_NAME", [db]);
  try {
    await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    const later = (await readdir(source)).filter((name) => name !== 'migration_lock.toml' && name > migration);
    for (const name of await readdir(source)) {
      if (name === 'migration_lock.toml' || name < migration) await cp(join(source, name), join(target, name), { recursive: true });
    }

    for (const boundary of [0, ...steps.map((_, index) => index + 1)]) {
      const name = boundary === 0 ? '导入迁移：带既有账户、会话、分类及账目升级，重复部署保持数据和历史'
        : `导入迁移：第 ${boundary} 条 DDL 后失败，核对实际结构并向前恢复`;
      await check(name, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const baseline = await run();
        assert.equal(baseline.code, 0, baseline.output);
        const fixture = await seedLedgerHistory(instance, db);
        await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        const previous = await snapshotLedgerHistory(instance, db);
        const ledger = await instance.query(db, 'SELECT * FROM ledger_entries');
        assert.equal((await checkTables(db)).length, 0);
        await mkdir(dirname(candidate));
        try {
          const partial = steps.slice(0, boundary).join(';\n') + ';\nINVALID_IMPORT_DDL;\n' + steps.slice(boundary).join(';\n');
          await writeFile(candidate, boundary === 0 ? sql : partial);
          const result = await run();
          if (boundary === 0) {
            assert.equal(result.code, 0, result.output);
          } else {
            assert.notEqual(result.code, 0);
            assert.equal((await checkTables(db)).length, boundary);
            const failed = await instance.query(db, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [migration]);
            assert.equal(failed.length, 1);
            assert.equal(failed[0].finished_at, null);
            assert.equal(failed[0].rolled_back_at, null);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            // The operator inspects the applied DDL, then executes only the remaining reviewed statements.
            for (const statement of steps.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
              'migrate', 'resolve', '--applied', migration, '--config', config],
            { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0);
          }
          assert.equal((await checkTables(db)).length, 3);
          const cleanupIndex = await instance.query(db, "SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='import_batches' AND INDEX_NAME='import_batches_state_cleaned_at_expires_at_idx' ORDER BY SEQ_IN_INDEX", [db]);
          assert.deepEqual(cleanupIndex.map((row) => row.name), ['state', 'cleaned_at', 'expires_at']);
          // Assert this migration preserved every existing field before applying unrelated later schema changes.
          assert.equal(await snapshotLedgerHistory(instance, db), previous);
          // Later migrations build on these tables; apply them so the schema coverage check sees the full model.
          for (const name of later) await cp(join(source, name), join(target, name), { recursive: true });
          const forward = await run(); assert.equal(forward.code, 0, forward.output);
          const afterForward = await snapshotLedgerHistory(instance, db);
          const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
          assert.equal(await snapshotLedgerHistory(instance, db), afterForward);
          // The later nickname migration adds a nullable column; preserve and compare every prior value.
          const upgraded = JSON.parse(await snapshotLedgerHistory(instance, db));
          for (const profile of upgraded.user_profiles) {
            assert.equal(profile.nickname, null);
            delete profile.nickname;
          }
          // 后续迁移新增列：核对默认值后投影，比较升级前的全部业务值。
          for (const category of upgraded.categories) {
            assert.equal(Number(category.is_preset), 0);
            delete category.is_preset;
          }
          assert.deepEqual(upgraded, JSON.parse(previous));
          const upgradedLedger = await instance.query(db, 'SELECT * FROM ledger_entries');
          for (const entry of upgradedLedger) {
            assert.equal(entry.scene, null);
            assert.equal(entry.source, 'manual');
            delete entry.scene;
            delete entry.source;
          }
          assert.deepEqual(upgradedLedger, ledger);
          const shadow = await instance.createDatabase();
          const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
          assert.equal(diff.code, 0, diff.output);
          await assert.rejects(instance.query(db, "INSERT INTO import_batches (id,user_id,state,version,created_at,expires_at) VALUES (?,?,'preview_ready',0,NOW(3),NOW(3))", [ledgerId(), fixture.userId]), (error) => error.errno === 3819);
        } finally {
          assert.equal(dirname(dirname(candidate)), target);
          await rm(dirname(candidate), { recursive: true, force: true, maxRetries: 5 });
          for (const name of later) await rm(join(target, name), { recursive: true, force: true, maxRetries: 5 });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-import-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
