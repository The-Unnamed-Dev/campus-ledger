import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import '../../deploy/db-backup/backup-worker-recovery.test.mjs';
import { createWorkerServer, parseListenTarget, parsePublishGid, prunePublishedBackups, publishBackupSet } from '../../deploy/db-backup/backup-worker.mjs';
import {
  assertDeployedTarget,
  changeBackupPermission,
  exitCodeFor,
  formatOutcome,
  parseArgs,
} from '../scripts/backup-permission.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

test('backup-permission CLI 严格校验参数、拒绝非管理员并记录只追加审计', async () => {
  assert.throws(() => parseArgs(['grant', 'admin_a', 'unknown_perm', '--confirm', 'db']));
  const parsed = parseArgs(['grant', 'admin_a', 'backup_read', '--confirm', 'db_local', '--reason', '联调授予']);
  assert.equal(parsed.permission, 'backup_read');

  const perms = new Map();
  const audits = [];
  const admin1 = '1'.repeat(32);
  const alice = '3'.repeat(32);
  const users = [
    { id: admin1, account: 'admin_a', role: 'admin', securityVersion: 0 },
    { id: alice, account: 'alice_u', role: 'user', securityVersion: 0 },
  ];
  const fakePrisma = {
    $transaction: async (fn) =>
      fn({
        $queryRaw: async (_query, account) => users.filter((user) => user.account === account),
        user: {
          update: async ({ where, data }) => {
            users.find((user) => user.id === where.id).securityVersion += data.securityVersion.increment;
          },
        },
        adminBackupPermission: {
          findUnique: async ({ where }) => perms.get(where.userId) ?? null,
          upsert: async ({ where, create, update }) => {
            const cur = perms.get(where.userId);
            const next = cur ? { ...cur, ...update } : { ...create };
            perms.set(where.userId, next);
            return next;
          },
        },
        backupExportAudit: {
          createMany: async ({ data }) => {
            audits.push(data);
            return data;
          },
        },
      }),
  };

  const nonAdmin = await changeBackupPermission({
    prisma: fakePrisma,
    operation: 'grant',
    account: 'alice_u',
    permission: 'backup_read',
    operator: 'script:op@host',
    reason: 'test',
  });
  assert.equal(nonAdmin.outcome, 'not_admin');
  assert.equal(exitCodeFor(nonAdmin), 2);

  const granted = await changeBackupPermission({
    prisma: fakePrisma,
    operation: 'grant',
    account: 'admin_a',
    permission: 'backup_read',
    operator: 'script:op@host',
    reason: 'audit check',
  });
  assert.equal(granted.outcome, 'granted');
  assert.ok(formatOutcome(granted).includes('granted'));
  assert.equal(audits.length, 1);

  const repeated = await changeBackupPermission({
    prisma: fakePrisma,
    operation: 'grant',
    account: 'admin_a',
    permission: 'backup_read',
    operator: 'script:op@host',
    reason: 'repeat',
  });
  assert.equal(repeated.outcome, 'unchanged');
  assert.equal(audits.length, 1);

  const revoked = await changeBackupPermission({
    prisma: fakePrisma,
    operation: 'revoke',
    account: 'admin_a',
    permission: 'backup_read',
    operator: 'script:op@host',
    reason: 'done',
  });
  assert.equal(revoked.outcome, 'revoked');
  assert.equal(audits.length, 2);
  assert.equal(users[0].securityVersion, 1);
});

test('部署授权仅接受本机固定库名及实例确认，并在事务确认身份后才尝试写入', async () => {
  const instanceUuid = '11111111-1111-1111-1111-111111111111';
  const input = {
    nodeEnv: 'production', databaseUrl: 'mysql://operator:fixture@127.0.0.1:3306/campus_ledger_prod',
    confirm: 'campus_ledger_prod', instanceUuid, reason: '隔离演练',
  };
  assert.throws(() => assertDeployedTarget({ ...input, nodeEnv: 'test' }));
  assert.throws(() => assertDeployedTarget({ ...input, databaseUrl: input.databaseUrl.replace('127.0.0.1', '10.0.0.42') }));
  assert.throws(() => assertDeployedTarget({ ...input, instanceUuid: undefined }));
  const target = assertDeployedTarget(input);
  let reads = 0;
  const prisma = { $transaction: async (fn) => fn({
    $queryRaw: async () => {
      reads++;
      return [{ db: target.database, uuid: '22222222-2222-2222-2222-222222222222' }];
    },
  }) };
  await assert.rejects(changeBackupPermission({ prisma, target, operation: 'grant', permission: 'account_export' }), /UUID/);
  assert.equal(reads, 1);
});

test('backup-worker 发布校验 #87 清单与 SHA256SUMS，HTTP 接口拒绝越权和注入载荷', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'cl-backup-worker-mjs-'));
  try {
    const sourceSetDir = join(scratch, 'source');
    const publishDir = join(scratch, 'published');
    const manifestBuf = Buffer.from(
      'format=1\nenvironment=test\nsource_uuid=11111111-1111-1111-1111-111111111111\nschema=campus\nrevision=' +
        '9'.repeat(40) +
        '\nauth_keyring_ref=v1\nrecovery_point_utc=20261201T010203Z\n',
    );
    const dbBuf = Buffer.from('gpg-encrypted-sql-dump');
    const avBuf = Buffer.from('gpg-encrypted-avatars');
    const shaSums = Buffer.from(
      [
        `${sha256Hex(manifestBuf)}  manifest`,
        `${sha256Hex(dbBuf)}  database.sql.gpg`,
        `${sha256Hex(avBuf)}  avatars.tar.gpg`,
      ].join('\n') + '\n',
    );
    await (await import('node:fs/promises')).mkdir(sourceSetDir, { recursive: true });
    await writeFile(join(sourceSetDir, 'manifest'), manifestBuf);
    await writeFile(join(sourceSetDir, 'database.sql.gpg'), dbBuf);
    await writeFile(join(sourceSetDir, 'avatars.tar.gpg'), avBuf);
    await writeFile(join(sourceSetDir, 'SHA256SUMS'), shaSums);

    const published = await publishBackupSet({ jobId: 'd'.repeat(32), sourceSetDir, publishDir });
    assert.equal(published.ok, true);
    assert.equal(published.recoveryPoint, '20261201T010203Z-999999999999');

    await writeFile(join(sourceSetDir, 'database.sql.gpg'), Buffer.from('tampered'));
    await assert.rejects(publishBackupSet({ jobId: 'e'.repeat(32), sourceSetDir, publishDir }), /manifest_invalid/);

    const token = randomBytes(16).toString('hex');
    const server = createWorkerServer({
      publishDir,
      backupRootDir: scratch,
      scriptPath: join(scratch, 'missing.sh'),
      envFile: join(scratch, 'missing.env'),
      token,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = server.address().port;
      const post = (body, authHeader) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              path: '/jobs',
              method: 'POST',
              headers: {
                ...(authHeader ? { Authorization: authHeader } : {}),
                'Content-Type': 'application/json',
              },
            },
            (r) => {
              r.resume();
              resolve(r.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify(body));
        });
      assert.equal(await post({ jobId: 'a'.repeat(32) }, 'Bearer wrong'), 401);
      assert.equal(await post({ jobId: 'a'.repeat(32), cmd: 'rm -rf /' }, `Bearer ${token}`), 400);
      assert.equal(await post({ jobId: 'not-hex' }, `Bearer ${token}`), 400);
    } finally {
      await new Promise((r) => server.close(() => r()));
    }

    // 校验 IPv6 地址解析、缺少 token 與非法 BACKUP_PUBLISH_GID 時 fail-closed
    assert.deepEqual(parseListenTarget('[::1]:9455'), { kind: 'tcp', host: '::1', port: 9455 });
    assert.throws(() => parsePublishGid(undefined));
    assert.throws(() => parsePublishGid('0'));
    assert.equal(parsePublishGid('1000'), 1000);
    assert.throws(() => parsePublishGid('<WEB_SERVICE_GID>'));
    assert.throws(() => parsePublishGid('abc'));
    assert.throws(() =>
      createWorkerServer({
        publishDir,
        backupRootDir: scratch,
        scriptPath: join(scratch, 'missing.sh'),
        envFile: join(scratch, 'missing.env'),
        token: '',
      }),
    );

    // 校验 sync 模式 503 lock_busy / 504 worker_timeout / sha256 校验不一致，以及 async 模式 202 + job-*.result.json
    let runnerMode = 'lock_busy';
    const syncServer = createWorkerServer({
      publishDir,
      backupRootDir: scratch,
      scriptPath: join(scratch, 'missing.sh'),
      envFile: join(scratch, 'missing.env'),
      token,
      mode: 'sync',
      runner: async () => {
        if (runnerMode === 'lock_busy') {
          return { code: 1, timedOut: false, stdout: '', stderr: 'other process holds the lock' };
        }
        if (runnerMode === 'timeout') {
          return { code: 1, timedOut: true, stdout: '', stderr: '' };
        }
        if (runnerMode === 'bad_digest') {
          return { code: 0, timedOut: false, stdout: `backup=source sha256=${'0'.repeat(64)}\n`, stderr: '' };
        }
        return { code: 0, timedOut: false, stdout: `backup=source sha256=${sha256Hex(shaSums)}\n`, stderr: '' };
      },
    });
    await new Promise((r) => syncServer.listen(0, '127.0.0.1', r));
    try {
      const port = syncServer.address().port;
      const callSync = (jobId) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              path: '/jobs',
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            },
            (r) => {
              let raw = '';
              r.on('data', (c) => (raw += c));
              r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(raw) }));
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ jobId }));
        });
      const busy = await callSync('1'.repeat(32));
      assert.equal(busy.status, 503);
      assert.equal(busy.body.reason, 'lock_busy');

      runnerMode = 'timeout';
      const tout = await callSync('2'.repeat(32));
      assert.equal(tout.status, 504);
      assert.equal(tout.body.reason, 'worker_timeout');

      runnerMode = 'bad_digest';
      await writeFile(join(sourceSetDir, 'database.sql.gpg'), dbBuf);
      const before = (await readdir(publishDir)).filter((name) => !name.startsWith('job-')).sort();
      const mismatch = await callSync('3'.repeat(32));
      assert.equal(mismatch.status, 500);
      assert.equal(mismatch.body.reason, 'manifest_invalid');
      const after = (await readdir(publishDir)).filter((name) => !name.startsWith('job-')).sort();
      assert.deepEqual(after, before);
    } finally {
      await new Promise((r) => syncServer.close(() => r()));
    }

    const asyncServer = createWorkerServer({
      publishDir,
      backupRootDir: scratch,
      scriptPath: join(scratch, 'missing.sh'),
      envFile: join(scratch, 'missing.env'),
      token,
      mode: 'async',
      runner: async () => ({
        code: 0,
        timedOut: false,
        stdout: `backup=source sha256=${sha256Hex(shaSums)}\n`,
        stderr: '',
      }),
    });
    await new Promise((r) => asyncServer.listen(0, '127.0.0.1', r));
    try {
      const port = asyncServer.address().port;
      const jobId = '4'.repeat(32);
      const res = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/jobs',
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          },
          (r) => {
            let raw = '';
            r.on('data', (c) => (raw += c));
            r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(raw) }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jobId }));
      });
      assert.equal(res.status, 202);
      assert.equal(res.body.accepted, true);

      const { readFile } = await import('node:fs/promises');
      let resultFile = null;
      for (let i = 0; i < 40; i++) {
        try {
          resultFile = JSON.parse(await readFile(join(publishDir, `job-${jobId}.result.json`), 'utf8'));
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      assert.equal(resultFile?.ok, true);
      assert.equal(resultFile?.jobId, jobId);
    } finally {
      await new Promise((r) => asyncServer.close(() => r()));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('发布目录按恢复点到期清理归档、清单和结果文件，并保留其他文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cl-backup-retention-'));
  const artifactId = 'a'.repeat(32);
  const jobId = 'b'.repeat(32);
  const now = Date.now();
  try {
    await writeFile(join(dir, `${artifactId}.tar`), 'synthetic');
    await writeFile(join(dir, `${artifactId}.manifest.json`), JSON.stringify({
      kind: 'backup_bundle', jobId, artifactId, expiresAt: new Date(now - 1).toISOString(),
    }));
    await writeFile(join(dir, `job-${jobId}.result.json`), '{}');
    await writeFile(join(dir, 'unrelated.txt'), 'preserve');
    await prunePublishedBackups(dir, 86_400_000, now);
    assert.deepEqual(await readdir(dir), ['unrelated.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
