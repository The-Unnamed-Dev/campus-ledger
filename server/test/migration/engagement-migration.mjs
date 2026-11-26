import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261123120000_engagement';
const resultMigration = '20261126110000_import_task_result';
export async function engagementMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-engagement-ddl-'));
  const source = join(root, 'prisma/migrations'), config = join(scratch, 'prisma.config.ts');
  const candidate = join(scratch, 'migrations', migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  const steps = sql.split(';').map(part => part.trim()).filter(Boolean);
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(join(scratch, 'migrations'));
    for (const name of await readdir(source)) if (name !== migration && name !== resultMigration) await cp(join(source, name), join(scratch, 'migrations', name), { recursive: true });
    for (const boundary of [0, 1, Math.floor(steps.length / 2), steps.length]) {
      await check(`积分迁移：${boundary === 0 ? '带既有用户与账务升级' : `第 ${boundary} 条后失败及向前恢复`}，重复部署保全数据`, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        assert.equal((await run()).code, 0);
        const fixture = await seedLedgerHistory(instance, db);
        await instance.query(db, `INSERT INTO ledger_entries(id,user_id,amount_minor,direction,category_id,occurred_on,created_at,updated_at)
          VALUES (?,?,100,'expense',?,'2026-11-01',?,?)`, [ledgerId(), fixture.userId, fixture.categoryId, fixture.now, fixture.now]);
        const original = await snapshotLedgerHistory(instance, db), ledger = await instance.query(db, 'SELECT * FROM ledger_entries');
        await mkdir(dirname(candidate));
        await cp(join(source, resultMigration), join(scratch, 'migrations', resultMigration), { recursive: true });
        try {
          await writeFile(candidate, boundary === 0 ? sql : `${steps.slice(0, boundary).join(';\n')};\nINVALID_ENGAGEMENT_DDL;\n${steps.slice(boundary).join(';\n')};`);
          const result = await run();
          if (boundary === 0) assert.equal(result.code, 0, result.output);
          else {
            assert.notEqual(result.code, 0);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            for (const statement of steps.slice(boundary)) await instance.query(db, statement);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'resolve', '--applied', migration, '--config', config],
              { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0);
          }
          assert.equal(await snapshotLedgerHistory(instance, db), original);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM ledger_entries'), ledger);
          // Following migrations are pending after resolving this injected failure.
          const upgraded = await run(); assert.equal(upgraded.code, 0, upgraded.output);
          const history = await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id');
          assert.equal((await run()).code, 0);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM _prisma_migrations ORDER BY id'), history);
          assert.equal((await instance.query(db, 'SELECT started_at FROM engagement_control WHERE id=1'))[0].started_at, null);
          assert.equal((await instance.query(db, 'SELECT COUNT(*) AS n FROM points_accounts'))[0].n, 0n);
          if (boundary === 0) {
            const shadow = await instance.createDatabase();
            const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
            assert.equal(diff.code, 0, diff.output);
          }
        } finally {
          assert.equal(dirname(dirname(candidate)), join(scratch, 'migrations'), '拒绝清理未知迁移路径');
          await rm(dirname(candidate), { recursive: true, force: true });
          const resultDirectory = join(scratch, 'migrations', resultMigration);
          assert.equal(dirname(resultDirectory), join(scratch, 'migrations'));
          await rm(resultDirectory, { recursive: true, force: true });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base), '拒绝清理未知夹具路径');
    assert.ok(resolve(scratch).startsWith(join(resolve(base), '.work-engagement-ddl-')), '拒绝清理未知夹具路径');
    await rm(scratch, { recursive: true, force: true });
  }
}
