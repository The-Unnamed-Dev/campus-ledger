import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const ledgerId = () => randomBytes(16).toString('hex');
export const ledgerKey = () => randomBytes(24).toString('base64url');

// These are the account/category/profile migrations whose rows this fixture
// snapshots. Later, unrelated migrations belong to their own upgrade suites.
const ledgerBaseline = [
  '20261102013710_account_foundation',
  '20261103075455_category_foundation',
  '20261103173500_user_profiles',
  '20261104030000_category_mutations',
  '20261112120000_profile_nickname',
];

export async function oldLedgerMigrations(root, scratch) {
  const source = join(root, 'prisma/migrations');
  await cp(join(root, 'test/migration/fixtures/prisma.config.ts'), join(scratch, 'prisma.config.ts'));
  await cp(join(root, 'prisma/schema.prisma'), join(scratch, 'schema.prisma'));
  await mkdir(join(scratch, 'migrations'));
  const names = (await readdir(source, { withFileTypes: true })).filter((row) => row.isDirectory()).map((row) => row.name).sort();
  for (const name of ledgerBaseline) {
    assert.ok(names.includes(name), `记账迁移夹具缺少基线迁移 ${name}`);
    await cp(join(source, name), join(scratch, 'migrations', name), { recursive: true });
  }
  await cp(join(source, 'migration_lock.toml'), join(scratch, 'migrations/migration_lock.toml'));
  return names.filter((name) => /_ledger_(foundation|fk_no_cascade|mutations)$/.test(name));
}

export async function seedLedgerHistory(instance, database) {
  const userId = ledgerId(), categoryId = ledgerId(), now = new Date('2026-11-01T00:00:00.000Z');
  await instance.query(database, 'INSERT INTO users(id,account,password_hash,created_at) VALUES (?,?,?,?)',
    [userId, 'ledger_upgrade_fixture', `scrypt$1$131072$8$1$${'0'.repeat(32)}$${'0'.repeat(128)}`, now]);
  await instance.query(database, 'INSERT INTO user_contacts(id,user_id,type,contact,verified_at) VALUES (?,?,?,?,?)',
    [ledgerId(), userId, 'email', 'ledger-fixture@example.com', now]);
  await instance.query(database, 'INSERT INTO auth_sessions(id,user_id,token_hash,security_version,created_at,expires_at,last_used_at) VALUES (?,?,?,?,?,?,?)',
    [ledgerId(), userId, ledgerId().repeat(2), 0, now, new Date('2099-01-01Z'), now]);
  await instance.query(database, 'INSERT INTO auth_challenges(id,purpose,account,contact_type,contact,key_id,secret_digest,state,created_at,expires_at,activation_deadline,user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [ledgerId(), 'registration', 'ledger_upgrade_fixture', 'email', 'ledger-fixture@example.com', 'fixture', 'a'.repeat(64), 'active', now, new Date('2099-01-01Z'), new Date('2099-01-01Z'), userId]);
  await instance.query(database, 'INSERT INTO auth_requests(id,key_hash,operation,key_id,fingerprint,state,owner_token,lease_until,status_code,result,user_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [ledgerId(), 'b'.repeat(64), 'fixture', 'fixture', 'c'.repeat(64), 'succeeded', ledgerId(), now, 200, JSON.stringify({ preserved: true }), userId, now, new Date('2099-01-01Z')]);
  await instance.query(database, 'INSERT INTO categories(id,user_id,name,icon,direction,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    [categoryId, userId, '升级前分类', 'food', 'expense', now, now]);
  await instance.query(database, 'INSERT INTO category_creations(user_id,key_hash,fingerprint,result,created_at) VALUES (?,?,?,?,?)',
    [userId, 'd'.repeat(64), 'e'.repeat(64), JSON.stringify({ id: categoryId }), now]);
  await instance.query(database, 'INSERT INTO user_profiles(user_id,school,grade,version) VALUES (?,?,?,?)', [userId, '人工学校', '一年级', 1]);
  return { userId, categoryId, now };
}

export async function snapshotLedgerHistory(instance, database) {
  const tables = ['users', 'user_contacts', 'auth_sessions', 'auth_challenges', 'auth_requests', 'auth_key_versions',
    'auth_rate_buckets', 'auth_rate_events', 'categories', 'category_creations', 'user_profiles'];
  const data = {};
  for (const table of tables) {
    const columns = await instance.query(database, "SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION", [database, table]);
    assert.ok(columns.length > 0);
    assert.ok(columns.every((column) => /^[a-z_]+$/.test(column.name)));
    data[table] = await instance.query(database, `SELECT * FROM ${table} ORDER BY ${columns.map((column) => column.name).join(',')}`);
  }
  return JSON.stringify(data);
}
