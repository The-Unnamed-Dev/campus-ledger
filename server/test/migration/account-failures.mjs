import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { migrate } from '../../scripts/db/command.mjs';

async function removeScratch(scratch, base) {
  if (dirname(resolve(scratch)) !== resolve(base) || !basename(scratch).startsWith('.work-accounts-')) {
    throw new Error('账号迁移临时目录归属不符，拒绝删除');
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}

export async function accountFailureChecks({ root, base, instance, check }) {
  const names = (await readdir(resolve(root, 'prisma/migrations'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const first = names[0]; assert.ok(first?.endsWith('_account_foundation'));
  const sql = await readFile(resolve(root, 'prisma/migrations', first, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  const createCount = statements.filter((part) => /CREATE TABLE/.test(part)).length;
  for (const boundary of [1, createCount, statements.length]) {
    await check(`真实账号迁移第 ${boundary} 条 DDL 后失败，拒绝盲重试并恢复`, async () => {
      const scratch = await mkdtemp(join(base, '.work-accounts-'));
      try {
        await cp(resolve(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
        await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
        await cp(resolve(root, 'prisma/migrations'), join(scratch, 'migrations'), { recursive: true });
        const fixtureName = '000_fixture_before';
        await mkdir(join(scratch, 'migrations', fixtureName));
        await writeFile(join(scratch, 'migrations', fixtureName, 'migration.sql'),
          "CREATE TABLE account_before_probe(id INT PRIMARY KEY, value VARCHAR(100)) ENGINE=InnoDB;\n" +
          "INSERT INTO account_before_probe VALUES (1, '既有人工数据');\n", 'utf8');
        const injected = statements.slice(0, boundary).join(';\n') + ';\nINVALID_ACCOUNT_MIGRATION;\n' +
          statements.slice(boundary).join(';\n') + ';\n';
        await writeFile(join(scratch, 'migrations', first, 'migration.sql'), injected, 'utf8');
        const database = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
        const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
        // 上一个边界的迁移进程可能还没被 MySQL 感知到断连，注入故障前先等锁。
        await waitForMigrationLocks(instance, database);
        assert.notEqual((await run()).code, 0);
        assert.equal((await instance.query(database, "SHOW TABLES LIKE 'users'")).length, 1);
        assert.equal((await instance.query(database, 'SELECT value FROM account_before_probe'))[0].value, '既有人工数据');
        const history = (await instance.query(database, 'SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [first]))[0];
        assert.equal(history.finished_at, null); assert.equal(history.rolled_back_at, null);
        await assertFailedHistoryBlocksDeploy(instance, database, run);
        // 本任务拥有且确认没有业务用户的可丢弃库，按 Spec 01 显式恢复，不自动 down/resolve。
        assert.equal(Number((await instance.query(database, 'SELECT COUNT(*) AS n FROM users'))[0].n), 0,
          '故障迁移不应留下业务用户，出现即为需要人工核对的副作用');
        await instance.rebuild(database);
        await writeFile(join(scratch, 'migrations', first, 'migration.sql'), sql, 'utf8');
        // 重建库不会释放命名锁；上一次失败部署的会话真正退出后再恢复部署。
        await waitForMigrationLocks(instance, database);
        const recovered = await run();
        assert.equal(recovered.code, 0, recovered.output);
        assert.equal((await instance.query(database, 'SELECT value FROM account_before_probe'))[0].value, '既有人工数据');
        const completed = await instance.query(database, 'SELECT migration_name, finished_at FROM _prisma_migrations');
        assert.equal(completed.length, names.length + 1, '恢复后的历史条数与迁移目录不一致');
        assert.ok(completed.every((row) => row.finished_at));
        await waitForMigrationLocks(instance, database);
        const repeated = await run();
        assert.equal(repeated.code, 0, repeated.output);
      } finally {
        await removeScratch(scratch, base);
      }
    });
  }
}
