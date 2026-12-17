import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261108100000_budget_settings';
const deleteMigration = '20261217180000_budget_delete';

export async function budgetMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-budget-ddl-'));
  const source = join(root, 'prisma/migrations');
  const config = join(scratch, 'prisma.config.ts');
  const target = join(scratch, 'migrations');
  const candidate = join(target, migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const deleteSql = await readFile(join(source, deleteMigration, 'migration.sql'), 'utf8');
  const deleteSteps = deleteSql.split(';').map((part) => part.trim()).filter(Boolean);
  const checkTables = (db) => instance.query(db,
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ('budgets','budget_operations') ORDER BY TABLE_NAME", [db]);
  const deleteShape = async (db) => {
    const [row] = await instance.query(db, `
      SELECT
        (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME='budget_operations'
            AND CONSTRAINT_NAME='budget_operations_budget_fkey' AND CONSTRAINT_TYPE='FOREIGN KEY') AS oldFk,
        (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME='budget_operations'
            AND CONSTRAINT_NAME='budget_operations_user_id_fkey' AND CONSTRAINT_TYPE='FOREIGN KEY') AS userFk,
        (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=? AND TABLE_NAME='budget_operations' AND COLUMN_NAME='operation') AS hasOperation`,
      [db, db, db]);
    return [Number(row.oldFk), Number(row.userFk), Number(row.hasOperation)];
  };
  const seedBudgetEvidence = async (db, userId) => {
    await instance.query(db, `INSERT INTO budgets(user_id,period,start_on,amount_minor,version)
      VALUES (?,'month','2026-11-01',150000,2)`, [userId]);
    await instance.query(db, `INSERT INTO budget_operations
      (user_id,key_hash,fingerprint,period,start_on,version,source,created_at,receipt_amount_minor,receipt_expires_at)
      VALUES (?,?,?,'month','2026-11-01',2,'api',NOW(3),150000,?)`,
    [userId, '1'.repeat(64), '2'.repeat(64), new Date('2099-01-01T00:00:00Z')]);
  };
  try {
    await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(target);
    for (const name of await readdir(source)) {
      // #175 的清除迁移依赖 budgets/budget_operations 已存在，不能与本段候选迁移同时隔离重放。
      if (name !== migration && name !== deleteMigration) {
        await cp(join(source, name), join(target, name), { recursive: true });
      }
    }

    for (const boundary of [0, ...steps.map((_, index) => index + 1)]) {
      const name = boundary === 0 ? '预算迁移：带既有账户、会话、分类及账目升级，重复部署保持数据和历史'
        : `预算迁移：第 ${boundary} 条 DDL 后失败，核对实际结构并向前恢复`;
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
          const partial = steps.slice(0, boundary).join(';\n') + ';\nINVALID_BUDGET_DDL;\n' + steps.slice(boundary).join(';\n');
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
          assert.equal((await checkTables(db)).length, 2);
          // 候选预算迁移应用后再补入 #175 的清除迁移，验证完整迁移链与模型一致。
          await cp(join(source, deleteMigration), join(target, deleteMigration), { recursive: true });
          const withDelete = await run();
          assert.equal(withDelete.code, 0, withDelete.output);
          assert.deepEqual(await deleteShape(db), [0, 1, 1]);
          const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
          assert.equal(await snapshotLedgerHistory(instance, db), previous);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), ledger);
          const shadow = await instance.createDatabase();
          const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
          assert.equal(diff.code, 0, diff.output);
          await assert.rejects(instance.query(db, "INSERT INTO budgets VALUES (?,'month','2026-11-01',-1,1)", [fixture.userId]),
            (error) => error.errno === 3819);
        } finally {
          assert.equal(dirname(dirname(candidate)), target);
          await rm(dirname(candidate), { recursive: true, force: true, maxRetries: 5 });
          // 清除迁移只在本轮验证完整链时临时放入；不能留给下一个中断边界当基线。
          await rm(join(target, deleteMigration), { recursive: true, force: true, maxRetries: 5 });
        }
      });
    }

    // #175：清除预算迁移。从「带预算与操作证据的旧库」升级，逐条 DDL 中断后按实际结构向前恢复。
    // 使用独立迁移目录，只包含早于 deleteMigration 的迁移，才能先建立旧结构再升级。
    const deleteScratch = await mkdtemp(join(base, '.work-budget-delete-ddl-'));
    const deleteTarget = join(deleteScratch, 'migrations');
    const deleteConfig = join(deleteScratch, 'prisma.config.ts');
    const deleteFile = join(deleteTarget, deleteMigration, 'migration.sql');
    try {
      await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), deleteConfig);
      await cp(join(root, 'prisma/schema.prisma'), join(deleteScratch, 'schema.prisma'));
      await mkdir(deleteTarget);
      for (const name of await readdir(source)) {
        if (name === 'migration_lock.toml' || name < deleteMigration) {
          await cp(join(source, name), join(deleteTarget, name), { recursive: true });
        }
      }
      // 逐语句边界在三组探测语句上会重复十几轮。覆盖每组 EXECUTE 之后（DDL 已生效）与其收尾之后即可。
      const deleteCandidates = new Set([0]);
      deleteSteps.forEach((statement, index) => {
        if (/^EXECUTE\s/i.test(statement)) {
          deleteCandidates.add(index + 1);
          deleteCandidates.add(index + 2);
        }
      });
      for (const boundary of deleteCandidates) {
        const name = boundary === 0
          ? '预算清除迁移：带既有预算与操作证据升级，保留旧行并更新约束'
          : `预算清除迁移：第 ${boundary} 条 DDL 后失败，核对实际结构并向前恢复`;
        await check(name, async () => {
          const db = await instance.createDatabase();
          const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
          delete env.MIGRATION_DATABASE_URL;
          delete env.SHADOW_DATABASE_URL;
          const run = () => migrate({ root, config: deleteConfig, env });
          const baseline = await run();
          assert.equal(baseline.code, 0, baseline.output);
          const fixture = await seedLedgerHistory(instance, db);
          await seedBudgetEvidence(db, fixture.userId);
          const before = await snapshotLedgerHistory(instance, db);
          const budgetsBefore = await instance.query(db, 'SELECT * FROM budgets');
          const operationsBefore = await instance.query(db, 'SELECT * FROM budget_operations');
          assert.deepEqual(await deleteShape(db), [1, 0, 0]);
          await mkdir(dirname(deleteFile), { recursive: true });
          try {
            if (boundary === 0) {
              await writeFile(deleteFile, deleteSql);
              const upgraded = await run();
              assert.equal(upgraded.code, 0, upgraded.output);
            } else {
              const partial = [...deleteSteps.slice(0, boundary), 'INVALID_BUDGET_DELETE_DDL', ...deleteSteps.slice(boundary)];
              await writeFile(deleteFile, partial.join(';\n') + ';\n');
              const failed = await run();
              assert.notEqual(failed.code, 0);
              const history = await instance.query(db, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [deleteMigration]);
              assert.equal(history.length, 1);
              assert.equal(history[0].finished_at, null);
              assert.equal(history[0].rolled_back_at, null);
              await assertFailedHistoryBlocksDeploy(instance, db, run);
              // 每句都探测 information_schema，重跑整份脚本即收敛。
              for (const statement of deleteSteps) await instance.query(db, statement);
              await writeFile(deleteFile, deleteSql);
              const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
                'migrate', 'resolve', '--applied', deleteMigration, '--config', deleteConfig],
              { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
              assert.equal(resolved.code, 0, resolved.output);
            }
            assert.deepEqual(await deleteShape(db), [0, 1, 1]);
            // 既有行不被重写：预算行原样保留，操作证据只多出默认 operation='put'。
            assert.deepEqual(await instance.query(db, 'SELECT * FROM budgets'), budgetsBefore);
            const operationsAfter = await instance.query(db, 'SELECT * FROM budget_operations');
            assert.deepEqual(operationsAfter.map((row) => {
              const copy = { ...row };
              delete copy.operation;
              return copy;
            }), operationsBefore);
            assert.ok(operationsAfter.every((row) => row.operation === 'put'));
            assert.equal(await snapshotLedgerHistory(instance, db), before);
            // 幂等重跑：不改变结构、行与历史。
            const migrationHistory = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
            assert.equal((await run()).code, 0);
            assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), migrationHistory);
            assert.deepEqual(await deleteShape(db), [0, 1, 1]);
            const shadow = await instance.createDatabase();
            const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
            assert.equal(diff.code, 0, diff.output);
            // 新约束生效：预算行可以删除而证据保留；没有归属的用户不能写入证据。
            await instance.query(db, "DELETE FROM budgets WHERE user_id=? AND period='month'", [fixture.userId]);
            assert.equal(Number((await instance.query(db, 'SELECT COUNT(*) AS n FROM budget_operations WHERE user_id=?', [fixture.userId]))[0].n), 1);
            await assert.rejects(instance.query(db, `INSERT INTO budget_operations
              (user_id,key_hash,fingerprint,operation,period,start_on,version,source,created_at)
              VALUES (?,?,?,'delete','month','2026-11-01',2,'api',NOW(3))`,
            ['f'.repeat(32), '3'.repeat(64), '4'.repeat(64)]), (error) => error.errno === 1452);
          } finally {
            assert.equal(dirname(dirname(deleteFile)), deleteTarget);
            await rm(dirname(deleteFile), { recursive: true, force: true, maxRetries: 5 });
          }
        });
      }
    } finally {
      assert.equal(dirname(resolve(deleteScratch)), resolve(base));
      assert.ok(basename(deleteScratch).startsWith('.work-budget-delete-ddl-'));
      await rm(deleteScratch, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(basename(scratch).startsWith('.work-budget-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
