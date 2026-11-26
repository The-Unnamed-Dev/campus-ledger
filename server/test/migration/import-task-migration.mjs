import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { command, migrate, modelCovered } from '../../scripts/db/command.mjs';
import { assertFailedHistoryBlocksDeploy } from './failed-history.mjs';
import { ledgerId, seedLedgerHistory, snapshotLedgerHistory } from './ledger-fixture.mjs';

const migration = '20261126110000_import_task_result';
export async function importTaskMigrationChecks({ root, base, instance, check }) {
  const scratch = await mkdtemp(join(base, '.work-import-task-ddl-'));
  const source = join(root, 'prisma/migrations'), config = join(scratch, 'prisma.config.ts');
  const candidate = join(scratch, 'migrations', migration, 'migration.sql');
  const sql = await readFile(join(source, migration, 'migration.sql'), 'utf8');
  try {
    await cp(join(base, 'fixtures/prisma.config.ts'), config);
    await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(join(scratch, 'migrations'));
    for (const name of await readdir(source)) if (name !== migration) await cp(join(source, name), join(scratch, 'migrations', name), { recursive: true });
    for (const failure of ['none', 'before', 'after']) {
      await check(`导入任务结果迁移：${failure}，既有积分/活动不改写且故障可向前恢复`, async () => {
        const db = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(db) };
        delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config, env });
        const baseline = await run(); assert.equal(baseline.code, 0, baseline.output);
        const fixture = await seedLedgerHistory(instance, db), eventId = ledgerId();
        await instance.query(db, `INSERT INTO engagement_events(id,user_id,kind,source_id,business_day,created_at,processed_at,next_attempt_at)
          VALUES (?,?,'import',?,'2026-11-25',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [eventId, fixture.userId, ledgerId()]);
        await instance.query(db, `INSERT INTO points_accounts(user_id,balance,version,sequence) VALUES (?,20,1,1)`, [fixture.userId]);
        await instance.query(db, `INSERT INTO point_entries(id,user_id,sequence,reward_key,reason,business_day,rules_version,delta,balance_after,created_at)
          VALUES (?,?,1,'import:2026-11-25','import','2026-11-25','points-v1',20,20,UTC_TIMESTAMP(3))`, [ledgerId(), fixture.userId]);
        const history = await snapshotLedgerHistory(instance, db), entries = await instance.query(db, 'SELECT * FROM point_entries');
        const events = await instance.query(db, 'SELECT * FROM engagement_events');
        await mkdir(dirname(candidate));
        try {
          await writeFile(candidate, failure === 'none' ? sql : failure === 'before' ? `INVALID_IMPORT_TASK_DDL;\n${sql}` : `${sql}\nINVALID_IMPORT_TASK_DDL;`);
          const result = await run();
          if (failure === 'none') assert.equal(result.code, 0, result.output);
          else {
            assert.notEqual(result.code, 0);
            await assertFailedHistoryBlocksDeploy(instance, db, run);
            if (failure === 'before') await instance.query(db, sql);
            await writeFile(candidate, sql);
            const resolved = await command(process.execPath, [resolve(root, 'node_modules/prisma/build/index.js'), 'migrate', 'resolve', '--applied', migration, '--config', config],
              { cwd: root, env, timeout: 30000, secrets: [instance.url(db), instance.user, instance.password] });
            assert.equal(resolved.code, 0, resolved.output);
          }
          assert.equal((await run()).code, 0);
          assert.equal(await snapshotLedgerHistory(instance, db), history);
          assert.deepEqual(await instance.query(db, 'SELECT * FROM point_entries'), entries);
          const after = await instance.query(db, 'SELECT * FROM engagement_events');
          assert.equal(after[0].reward_result, null);
          assert.deepEqual(after.map(row => { const old = { ...row }; delete old.reward_result; return old; }), events);
          // The old consumer can still finish an event without attributing a winner.
          await instance.query(db, 'UPDATE engagement_events SET processed_at=UTC_TIMESTAMP(3) WHERE id=?', [eventId]);
          assert.equal((await instance.query(db, 'SELECT reward_result FROM engagement_events WHERE id=?', [eventId]))[0].reward_result, null);
          if (failure === 'none') {
            const shadow = await instance.createDatabase();
            const diff = await modelCovered({ root, env: { ...env, SHADOW_DATABASE_URL: instance.url(shadow) }, timeout: 60000 });
            assert.equal(diff.code, 0, diff.output);
          }
        } finally {
          assert.equal(dirname(dirname(candidate)), join(scratch, 'migrations'));
          await rm(dirname(candidate), { recursive: true, force: true });
        }
      });
    }
  } finally {
    assert.equal(dirname(resolve(scratch)), resolve(base));
    assert.ok(resolve(scratch).startsWith(join(resolve(base), '.work-import-task-ddl-')));
    await rm(scratch, { recursive: true, force: true });
  }
}
