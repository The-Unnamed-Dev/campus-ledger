import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { command, migrate } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { ledgerId } from './ledger-fixture.mjs';

const migration = '20261219090000_subscription_planned_expense_soft_delete';
const tables = ['subscriptions', 'planned_expenses'];

// 使用升级前的列集。升级后仍用相同的 SQL 模拟旧服务写入。
async function insertPair(query, userId) {
  await query(`INSERT INTO subscriptions (id,user_id,name,amount_minor,cycle,next_renewal_on,version,updated_at)
    VALUES (?,?,'存量会员',1500,'monthly','2026-12-10',1,NOW(3))`, [ledgerId(), userId]);
  await query(`INSERT INTO planned_expenses (id,user_id,name,amount_minor,planned_on,updated_at)
    VALUES (?,?,'存量计划',29900,'2026-12-10',NOW(3))`, [ledgerId(), userId]);
}

export async function softDeleteMigrationChecks({ root, base, instance, check }) {
  const source = join(root, 'prisma/migrations');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map((s) => s.trim()).filter(Boolean);
  const boundaries = steps.flatMap((s, i) => /^EXECUTE\s/i.test(s) ? [i + 1] : []);
  assert.equal(boundaries.length, tables.length);

  for (const [completed, boundary] of [0, ...boundaries].entries()) {
    await check(completed ? `软删除迁移：第 ${completed} 次 DDL 后中断并向前恢复` : '软删除迁移：带数据升级、重入及旧版读写', async () => {
      const scratch = await mkdtemp(join(base, '.work-soft-delete-'));
      try {
        const config = join(scratch, 'prisma.config.ts');
        const target = join(scratch, 'migrations');
        const candidate = join(target, migration, 'migration.sql');
        await cp(join(base, 'fixtures/prisma.config.ts'), config);
        await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
        await mkdir(target);
        for (const name of await readdir(source)) {
          if (name === 'migration_lock.toml' || name < migration) {
            await cp(join(source, name), join(target, name), { recursive: true });
          }
        }
        const db = await instance.createDatabase();
        const query = (statement, params) => instance.query(db, statement, params);
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL;
        delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const deploy = async () => {
          await waitForMigrationLocks(instance, db);
          const result = await run();
          assert.equal(result.code, 0, result.output);
        };
        const columns = async () => (await query(`SELECT TABLE_NAME AS tbl FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('subscriptions','planned_expenses')
          AND COLUMN_NAME='deleted_at' AND IS_NULLABLE='YES' AND COLUMN_TYPE='datetime(3)'
          ORDER BY TABLE_NAME`)).map((c) => c.tbl);
        const snapshot = async () => {
          const rows = [];
          for (const table of tables) rows.push(...await query(`SELECT * FROM ${table} ORDER BY id`));
          return rows;
        };
        await deploy();
        const owner = ledgerId();
        await query('INSERT INTO users (id,account,password_hash) VALUES (?,?,?)', [owner, 'soft_owner', 'fixture']);
        await insertPair(query, owner);
        const original = await snapshot();
        assert.equal(original.length, 2);
        assert.deepEqual(await columns(), []);
        const verifyUpgrade = async () => {
          assert.deepEqual(await columns(), [...tables].sort());
          assert.deepEqual(await snapshot(), original.map((row) => ({ ...row, deleted_at: null })));
        };

        await mkdir(dirname(candidate));
        if (completed) {
          const partial = [...steps.slice(0, boundary), 'INVALID_SOFT_DELETE_DDL', ...steps.slice(boundary)];
          await writeFile(candidate, partial.join(';\n') + ';\n');
          await waitForMigrationLocks(instance, db);
          assert.notEqual((await run()).code, 0);
          assert.deepEqual(await columns(), tables.slice(0, completed).sort());
          await assertFailedHistoryBlocksDeploy(instance, db, run);
          for (const step of steps) await query(step);
          await verifyUpgrade();
          await writeFile(candidate, sql);
          const result = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'),
            'migrate', 'resolve', '--applied', migration, '--config', config],
          { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
          assert.equal(result.code, 0, result.output);
        } else {
          await writeFile(candidate, sql);
        }
        await deploy();
        await verifyUpgrade();
        await query('UPDATE subscriptions SET deleted_at=NOW(3),enabled=0,canceled_at=NOW(3),version=2 WHERE user_id=?', [owner]);
        await query("UPDATE planned_expenses SET deleted_at=NOW(3),status='canceled',canceled_at=NOW(3),version=2 WHERE user_id=?", [owner]);
        await insertPair(query, owner);
        const mixed = await snapshot();
        assert.equal(mixed.filter((r) => r.deleted_at === null).length, 2);
        assert.equal(mixed.filter((r) => r.deleted_at !== null).length, 2);
        const history = await query('SELECT * FROM _prisma_migrations ORDER BY id');
        for (const step of steps) await query(step);
        await deploy();
        assert.deepEqual(await snapshot(), mixed);
        assert.deepEqual(await query('SELECT * FROM _prisma_migrations ORDER BY id'), history);
        // 旧版不识别 deleted_at，仍只能选到后写入的那一行。
        assert.equal((await query('SELECT id FROM subscriptions WHERE user_id=? AND enabled=1', [owner])).length, 1);
        assert.equal((await query("SELECT id FROM planned_expenses WHERE user_id=? AND status='planned'", [owner])).length, 1);
      } finally {
        assert.equal(dirname(resolve(scratch)), resolve(base));
        assert.ok(basename(scratch).startsWith('.work-soft-delete-'));
        await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  }
}
