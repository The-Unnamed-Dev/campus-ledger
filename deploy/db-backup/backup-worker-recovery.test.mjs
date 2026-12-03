import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkerServer } from './backup-worker.mjs';

const linuxRoot = process.platform === 'linux' && process.getuid() === 0;

for (const scenario of ['timeout', 'shutdown']) {
  test('worker restores the source service after ' + scenario, { skip: !linuxRoot }, async (t) => {
    const temp = await mkdtemp('/tmp/cl-backup-worker-');
    const source = await mkdtemp('/dev/shm/cl-backup-worker-');
    const lockDir = await mkdtemp('/run/lock/campus-ledger-worker-test-');
    t.after(async () => {
      await Promise.all([temp, source, lockDir].map((path) => rm(path, { recursive: true, force: true })));
    });
    const mount = join(temp, 'mounted-source');
    const avatar = join(mount, 'avatars');
    const bin = join(temp, 'bin');
    const gpg = join(temp, 'gpg');
    const published = join(temp, 'published');
    const envFile = join(temp, 'backup.env');
    const state = join(temp, 'source-state');
    const mysqlSocket = join(temp, 'mysql.sock');
    const clientFile = join(temp, 'fixture.cnf');
    const lockFile = join(lockDir, 'maintenance.lock');
    const jobId = 'e'.repeat(32);
    const token = 'synthetic-worker-test-token';
    const uuid = '11111111-1111-1111-1111-111111111111';
    const schema = 'fixture_db';

    for (const dir of [avatar, bin, gpg, published]) await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(avatar, '.avatar-volume.json'), '{"environment":"test"}');
    await writeFile(clientFile, '', { mode: 0o600 });
    await writeFile(state, 'active');
    await writeFile(join(bin, 'mountpoint'), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
    await writeFile(join(bin, 'systemctl'), [
      '#!/bin/bash',
      'case "$1:$2" in',
      '  show:--property=LoadState) echo loaded ;;',
      '  show:--property=ActiveState) cat "$FIXTURE_STATE" ;;',
      '  stop:*) printf inactive > "$FIXTURE_STATE" ;;',
      '  start:*) printf active > "$FIXTURE_STATE" ;;',
      '  is-active:*) test "$(cat "$FIXTURE_STATE")" = active ;;',
      '  *) exit 1 ;;',
      'esac', '',
    ].join('\n'), { mode: 0o700 });
    await writeFile(join(bin, 'mysql'), [
      '#!/bin/bash',
      'case "$*" in',
      '  *server_uuid*) printf "' + uuid + '\\t' + schema + '\\t8.4.11\\n" ;;',
      // Force the runner to exhaust its TERM grace before Bash can run its EXIT trap.
      '  *InnoDB*) trap "" TERM; touch "$FIXTURE_WAITING"; sleep 30; echo 0 ;;',
      '  *) exit 1 ;;',
      'esac', '',
    ].join('\n'), { mode: 0o700 });
    const waiting = join(temp, 'query-started');
    await writeFile(envFile, Object.entries({
      PATH: bin + ':' + process.env.PATH, FIXTURE_STATE: state, FIXTURE_WAITING: waiting, LEDGER_BACKUP_ENV: 'test',
      LEDGER_BACKUP_APP: 'campus-ledger-fixture.service', LEDGER_BACKUP_AUTH_KEY_REF: 'fixture',
      LEDGER_MYSQL_SCHEMA: schema, LEDGER_MYSQL_UUID: uuid, LEDGER_GPG_RECIPIENT: 'a'.repeat(40),
      LEDGER_BACKUP_DIR: source, LEDGER_MYSQL_CNF: clientFile, LEDGER_GPG_HOME: gpg,
      LEDGER_BACKUP_LOCK: lockFile, LEDGER_AVATAR_MOUNT: mount, LEDGER_AVATAR_DIR: avatar,
      LEDGER_MYSQL_SOCKET: mysqlSocket, LEDGER_MYSQL_BIN: bin,
    }).map(([name, value]) => name + "='" + value + "'").join('\n'));

    const socket = net.createServer();
    socket.listen(mysqlSocket);
    await once(socket, 'listening');
    t.after(() => socket.close());
    const shutdown = new AbortController();
    const worker = createWorkerServer({
      publishDir: published, backupRootDir: source, scriptPath: fileURLToPath(new URL('./backup.sh', import.meta.url)),
      envFile, token, timeoutMs: scenario === 'timeout' ? 1500 : 20_000, shutdownSignal: shutdown.signal,
    });
    worker.listen(0, '127.0.0.1');
    await once(worker, 'listening');
    t.after(() => { shutdown.abort(); worker.close(); });
    const res = await fetch('http://127.0.0.1:' + worker.address().port + '/jobs', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ jobId }),
    });
    assert.equal(res.status, 202);
    assert.equal(await readEventually(waiting, 1000), '');
    assert.equal(await readFile(state, 'utf8'), 'inactive');
    if (scenario === 'shutdown') shutdown.abort();

    const receipt = JSON.parse(await readEventually(join(published, 'job-' + jobId + '.result.json'), 9000));
    assert.equal(receipt.reason, 'worker_timeout');
    assert.equal(await readFile(state, 'utf8'), 'active');
    await assert.rejects(readFile(lockFile + '.worker-resume'), { code: 'ENOENT' });
  });
}

async function readEventually(file, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}
