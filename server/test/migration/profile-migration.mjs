import assert from 'node:assert/strict';
import { assertFailedHistoryBlocksDeploy, waitForMigrationLocks } from './failed-history.mjs';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { migrate } from '../../scripts/db/command.mjs';

export async function profileMigrationChecks({ root, base, instance, check }) {
  const source = resolve(root, 'prisma/migrations');
  const names = (await readdir(source, { withFileTypes: true })).filter((row) => row.isDirectory()).map((row) => row.name).sort();
  const name = names.find((value) => value.endsWith('_user_profiles'));
  assert.ok(name);
  const sql = await readFile(join(source, name, 'migration.sql'), 'utf8');
  const statements = sql.split(';').map((part) => part.trim()).filter(Boolean);
  assert.equal(statements.length, 9);
  const userId = randomBytes(16).toString('hex'), categoryId = randomBytes(16).toString('hex');
  const seed = async (database) => {
    await instance.query(database, 'INSERT INTO users(id,account,password_hash,created_at) VALUES (?,?,?,?)',
      [userId, 'profile_ddl_fixture', 'artificial-password-hash', '2026-11-01 00:00:00.000']);
    await instance.query(database, 'INSERT INTO categories(id,user_id,name,icon,direction,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
      [categoryId, userId, '既有分类', 'other', 'expense', '2026-11-01 00:00:00.000', '2026-11-01 00:00:00.000']);
  };
  const oldData = async (database) => JSON.stringify(await Promise.all(['users', 'categories'].map((table) =>
    instance.query(database, `SELECT * FROM ${table} ORDER BY id`))));
  const structure = async (database) => Promise.all(['user_profiles', 'profile_requests', 'avatar_resources', 'avatar_volumes']
    .map((table) => instance.query(database, `SHOW CREATE TABLE ${table}`)));
  async function prepareScratch(scratch) {
    await cp(join(base, 'fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
    await cp(resolve(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
    await mkdir(join(scratch, 'migrations'));
    for (const previous of names.filter((value) => value < name))
      await cp(join(source, previous), join(scratch, 'migrations', previous), { recursive: true });
    await cp(join(source, 'migration_lock.toml'), join(scratch, 'migrations/migration_lock.toml'));
  }
  async function removeScratch(scratch) {
    assert.equal(dirname(resolve(scratch)), resolve(base)); assert.ok(basename(scratch).startsWith('.work-profile-ddl-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
  const reference = await instance.createDatabase();
  const referenceEnv = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(reference) };
  delete referenceEnv.MIGRATION_DATABASE_URL; delete referenceEnv.SHADOW_DATABASE_URL;
  const referenceScratch = await mkdtemp(join(base, '.work-profile-ddl-'));
  let expectedStructure;
  try {
    // The recovery fixture stops at this migration. Compare it with the same historical schema.
    await prepareScratch(referenceScratch);
    await cp(join(source, name), join(referenceScratch, 'migrations', name), { recursive: true });
    assert.equal((await migrate({ root, config: join(referenceScratch, 'prisma.config.ts'), env: referenceEnv })).code, 0);
    expectedStructure = await structure(reference);
  } finally {
    await removeScratch(referenceScratch);
  }
  for (let boundary = 1; boundary <= statements.length; boundary++) {
    await check(`资料迁移第 ${boundary} 条 DDL 后中断：部分结构、失败历史、拒绝盲重试与重建恢复`, async () => {
      const scratch = await mkdtemp(join(base, '.work-profile-ddl-'));
      try {
        await prepareScratch(scratch);
        const database = await instance.createDatabase();
        const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
        delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
        const run = () => migrate({ root, config: join(scratch, 'prisma.config.ts'), env });
        assert.equal((await run()).code, 0); await seed(database);
        const before = await oldData(database);
        const history = await instance.query(database, 'SELECT migration_name,checksum FROM _prisma_migrations ORDER BY migration_name');
        await mkdir(join(scratch, 'migrations', name));
        const file = join(scratch, 'migrations', name, 'migration.sql');
        await writeFile(file, statements.slice(0, boundary).join(';\n') + ';\nINVALID_PROFILE_DDL;\n' +
          statements.slice(boundary).join(';\n') + ';\n');
        assert.notEqual((await run()).code, 0);
        const partial = await instance.query(database,
          "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ('user_profiles','profile_requests','avatar_resources','avatar_volumes')", [database]);
        assert.equal(partial.length, Math.min(boundary, 4));
        const foreignKeys = await instance.query(database,
          "SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME IN ('user_profiles','profile_requests','avatar_resources')", [database]);
        assert.equal(foreignKeys.length, Math.max(0, boundary - 4));
        assert.equal(await oldData(database), before);
        const failed = await instance.query(database, 'SELECT finished_at,rolled_back_at FROM _prisma_migrations WHERE migration_name=?', [name]);
        assert.equal(failed.length, 1); assert.equal(failed[0].finished_at, null); assert.equal(failed[0].rolled_back_at, null);
        await assertFailedHistoryBlocksDeploy(instance, database, run);
        assert.equal(await oldData(database), before);
        // Spec 01 local/test path: rebuild only this invocation's disposable DB, restore the identical artificial recovery point.
        await instance.rebuild(database);
        await rm(join(scratch, 'migrations', name), { recursive: true });
        // 重建库不释放命名锁：上一次失败部署的会话退出后再部署旧历史。
        await waitForMigrationLocks(instance, database);
        assert.equal((await run()).code, 0); await seed(database);
        assert.equal(await oldData(database), before);
        assert.deepEqual(await instance.query(database, 'SELECT migration_name,checksum FROM _prisma_migrations ORDER BY migration_name'), history);
        await mkdir(join(scratch, 'migrations', name)); await writeFile(file, sql);
        assert.equal((await run()).code, 0);
        assert.deepEqual(await structure(database), expectedStructure);
        const completed = await instance.query(database, 'SELECT migration_name,checksum,finished_at,rolled_back_at FROM _prisma_migrations ORDER BY migration_name');
        assert.ok(completed.every((row) => row.finished_at && !row.rolled_back_at));
        assert.deepEqual(completed.filter((row) => row.migration_name !== name).map(({ migration_name, checksum }) => ({ migration_name, checksum })), history);
        await instance.query(database, 'INSERT INTO user_profiles(user_id,school,grade) VALUES (?,?,?)', [userId, '恢复后学校', '一年级']);
        await assert.rejects(instance.query(database, 'INSERT INTO user_profiles(user_id) VALUES (?)', [randomBytes(16).toString('hex')]));
        const profile = await instance.query(database, 'SELECT * FROM user_profiles');
        assert.equal((await run()).code, 0);
        assert.deepEqual(await instance.query(database, 'SELECT * FROM user_profiles'), profile);
        assert.equal(await oldData(database), before);
        assert.deepEqual(await instance.query(database, 'SELECT migration_name,checksum,finished_at,rolled_back_at FROM _prisma_migrations ORDER BY migration_name'), completed);
        assert.equal((await instance.query(database,
          "SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME IN ('user_profiles','profile_requests','avatar_resources')", [database])).length, 5);
      } finally {
        await removeScratch(scratch);
      }
    });
  }
}
