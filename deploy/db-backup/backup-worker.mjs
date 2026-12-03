import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, chown, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import http from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HEX32 = /^[a-f0-9]{32}$/;
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const DAY_MS = 86_400_000;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function assertSafeSegment(segment) {
  if (!SAFE_SEGMENT.test(segment) || segment === '.' || segment === '..' || segment.includes('..')) {
    throw new Error('unsafe_path_segment');
  }
  return segment;
}

export function packUstarArchive(entries) {
  const blocks = [];
  for (const entry of entries) {
    assertSafeSegment(entry.name);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    if (nameBytes.length > 99) throw new Error('tar_member_name_too_long');
    const header = Buffer.alloc(512, 0);
    nameBytes.copy(header, 0);
    header.write('0000640\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${entry.content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${'0'.padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (entry.content.length > 0) {
      blocks.push(entry.content);
      const remainder = entry.content.length % 512;
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

async function readRegularFileStrict(dir, name) {
  assertSafeSegment(name);
  const baseStat = await lstat(dir);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw new Error('invalid_directory');
  const canonicalBase = await realpath(dir);
  const target = join(dir, name);
  const stat = await lstat(target);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('unsafe_file');
  const canonicalTarget = await realpath(target);
  if (dirname(canonicalTarget) !== canonicalBase) throw new Error('path_escaped');
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fh = await open(canonicalTarget, fsConstants.O_RDONLY | noFollow);
  try {
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

async function writeAtomic(dir, filename, content, publishGid) {
  assertSafeSegment(filename);
  await mkdir(dir, { recursive: true, mode: 0o750 });
  if (publishGid !== undefined) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
      throw new Error('invalid_publish_directory');
    }
    await chown(dir, -1, publishGid);
    await chmod(dir, 0o750);
  }
  const tmp = resolve(dir, `.tmp.${filename}.${randomBytes(8).toString('hex')}`);
  const dest = resolve(dir, filename);
  try {
    const fh = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o640);
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (publishGid !== undefined) {
      await chown(tmp, -1, publishGid);
    }
    await chmod(tmp, 0o640);
    await rename(tmp, dest);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/**
 * 将 #87 backup.sh 产出的加密备份集校验后原子发布到 Web 进程只读目录。
 * Web 进程无需访问完整备份源目录，也不持有 GPG 私钥或 root 权限。
 */
export async function publishBackupSet({ jobId, sourceSetDir, publishDir, publishGid, expectedManifestDigest, retentionMs }) {
  if (!HEX32.test(jobId)) throw new Error('invalid_job_id');
  const required = ['manifest', 'SHA256SUMS', 'database.sql.gpg', 'avatars.tar.gpg'];
  const contents = new Map();
  for (const name of required) {
    contents.set(name, await readRegularFileStrict(sourceSetDir, name));
  }

  const manifestText = contents.get('manifest').toString('utf8');
  const fields = Object.fromEntries(
    manifestText
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf('=');
        return idx === -1 ? [line, ''] : [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );
  if (fields.format !== '1' || !fields.environment || !fields.recovery_point_utc || !fields.revision) {
    throw new Error('manifest_invalid');
  }

  const sumsLines = contents
    .get('SHA256SUMS')
    .toString('utf8')
    .trim()
    .split(/\r?\n/);
  const expectedSums = new Map();
  for (const line of sumsLines) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (!match) throw new Error('manifest_invalid');
    expectedSums.set(match[2], match[1]);
  }
  for (const name of ['manifest', 'database.sql.gpg', 'avatars.tar.gpg']) {
    if (expectedSums.get(name) !== sha256Hex(contents.get(name))) {
      throw new Error('manifest_invalid');
    }
  }

  const recoveryPoint = `${fields.recovery_point_utc}-${fields.revision.slice(0, 12)}`;
  const artifactId = randomBytes(16).toString('hex');
  const manifestDigest = sha256Hex(contents.get('SHA256SUMS'));
  if (expectedManifestDigest !== undefined && manifestDigest !== expectedManifestDigest) {
    throw new Error('manifest_invalid');
  }
  const createdAt = new Date().toISOString();
  let expiresAt;
  if (retentionMs !== undefined) {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(fields.recovery_point_utc);
    if (!match) throw new Error('manifest_invalid');
    const [, year, month, day, hour, minute, second] = match;
    const recoveryAt = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    if (!Number.isFinite(recoveryAt) || recoveryAt + retentionMs <= Date.now()) throw new Error('manifest_invalid');
    expiresAt = new Date(recoveryAt + retentionMs).toISOString();
  }
  const bundle = packUstarArchive(required.map((name) => ({ name, content: contents.get(name) })));
  const artifactDigest = sha256Hex(bundle);
  const artifactBytes = String(bundle.length);

  await writeAtomic(publishDir, `${artifactId}.tar`, bundle, publishGid);
  try {
    await writeAtomic(
      publishDir,
      `${artifactId}.manifest.json`,
      Buffer.from(
        JSON.stringify({
          format: 1,
          kind: 'backup_bundle',
          jobId,
          artifactId,
          environment: fields.environment,
          recoveryPoint,
          manifestDigest,
          artifactDigest,
          artifactBytes,
          createdAt,
          expiresAt,
        }),
        'utf8',
      ),
      publishGid,
    );
  } catch (error) {
    await unlink(join(publishDir, `${artifactId}.tar`)).catch(() => undefined);
    throw error;
  }

  return {
    ok: true,
    environment: fields.environment,
    recoveryPoint,
    artifactId,
    manifestDigest,
    artifactDigest,
    artifactBytes,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

export async function prunePublishedBackups(publishDir, retentionMs, now = Date.now()) {
  const directory = await lstat(publishDir).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!directory) return;
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('invalid_publish_directory');
  const names = await readdir(publishDir);
  const expired = new Set();
  for (const name of names) {
    if (!/^[a-f0-9]{32}\.manifest\.json$/.test(name)) continue;
    const bytes = await readRegularFileStrict(publishDir, name).catch(() => null);
    if (!bytes) continue;
    try {
      const manifest = JSON.parse(bytes.toString('utf8'));
      if (manifest.kind === 'backup_bundle' && manifest.artifactId === name.slice(0, 32) &&
          Number.isFinite(Date.parse(manifest.expiresAt)) && Date.parse(manifest.expiresAt) <= now) {
        expired.add(manifest.artifactId);
        if (HEX32.test(manifest.jobId)) expired.add(manifest.jobId);
      }
    } catch {
      // A malformed file is still removed when the normal retention deadline passes.
    }
  }
  for (const name of names) {
    const match = /^(?:job-)?([a-f0-9]{32})\.(?:tar|manifest\.json|result\.json)$/.exec(name);
    if (!match && !/^\.tmp\.(?:job-)?[a-f0-9]{32}\.(?:tar|manifest\.json|result\.json)\.[a-f0-9]{16}$/.test(name)) continue;
    const path = join(publishDir, name);
    try {
      const stat = await lstat(path);
      if (stat.isFile() && (expired.has(match?.[1]) || stat.mtimeMs + retentionMs <= now)) await unlink(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function runBackupProcess({ scriptPath, envFile, timeoutMs, signal, operation }) {
  return new Promise((resolveResult) => {
    const child = spawn('/bin/bash', ['-c', 'set -a && source "$1" && set +a && exec /bin/bash "$2" "$3"', '_', envFile, scriptPath, operation], {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let killTimer;
    const signalGroup = (name) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, name);
        } catch {
          // The process group has already exited.
        }
      }
    };
    const stopChild = () => {
      if (killTimer) return;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => signalGroup('SIGKILL'), 5000);
      killTimer.unref();
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 16384) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolveResult({ code: code ?? 1, timedOut: timedOut || aborted, stdout, stderr });
    });
    child.on('error', () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolveResult({ code: 1, timedOut: false, stdout, stderr: 'spawn_failed' });
    });
  });
}

function recoverSource(scriptPath, envFile) {
  return runBackupProcess({ scriptPath, envFile, operation: '--recover-worker', timeoutMs: 125_000 });
}

async function runFixedBackupScript({ scriptPath, envFile, timeoutMs, signal }) {
  const result = await runBackupProcess({ scriptPath, envFile, timeoutMs, signal, operation: '--worker' });
  if (result.timedOut || result.code !== 0) {
    const recovery = await recoverSource(scriptPath, envFile);
    if (recovery.code !== 0) {
      console.error('BACKUP_SOURCE_RECOVERY_FAILED');
      return { ...result, code: 1, timedOut: false, stderr: 'source_recovery_failed' };
    }
  }
  return result;
}

function authorized(header, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length < 16) return false;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function parseListenTarget(listen) {
  if (listen.startsWith('unix:')) {
    const socketPath = listen.slice(5);
    if (!socketPath.startsWith('/')) throw new Error('unix_socket_must_be_absolute');
    return { kind: 'unix', socketPath };
  }
  const idx = listen.lastIndexOf(':');
  if (idx <= 0) throw new Error('invalid_listen_address');
  const rawHost = listen.slice(0, idx);
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const port = Number(listen.slice(idx + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_listen_port');
  return { kind: 'tcp', host, port };
}

export function createWorkerServer({
  publishDir,
  backupRootDir,
  scriptPath,
  envFile,
  token,
  publishGid,
  mode = 'async',
  timeoutMs = 720_000,
  retentionMs,
  runner = runFixedBackupScript,
  shutdownSignal,
}) {
  if (!isAbsolute(publishDir) || !isAbsolute(backupRootDir)) {
    throw new Error('publishDir 与 backupRootDir 必须是绝对路径');
  }
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('BACKUP_WORKER_TOKEN 必须配置且不少于 16 个字符（fail-closed）');
  }
  let inFlight = false;

  async function executeJob(jobId, signal) {
    let outcome;
    try {
      const execResult = await runner({ scriptPath, envFile, timeoutMs, signal });
      if (execResult.timedOut) {
        outcome = { status: 504, body: { ok: false, reason: 'worker_timeout' } };
      } else if (execResult.code !== 0) {
        const reason = execResult.stderr.includes('holds the lock') ? 'lock_busy' : 'backup_failed';
        outcome = { status: reason === 'lock_busy' ? 503 : 500, body: { ok: false, reason } };
      } else {
        const match = /^backup=([a-zA-Z0-9._-]+)\s+sha256=([a-f0-9]{64})$/m.exec(execResult.stdout.trim());
        if (!match) {
          outcome = { status: 500, body: { ok: false, reason: 'manifest_invalid' } };
        } else {
          const setName = assertSafeSegment(match[1]);
          const published = await publishBackupSet({
            jobId,
            sourceSetDir: join(backupRootDir, setName),
            publishDir,
            publishGid,
            expectedManifestDigest: match[2],
            retentionMs,
          });
          outcome = { status: 200, body: published };
        }
      }
    } catch (error) {
      const reason = error instanceof Error && error.message === 'manifest_invalid' ? 'manifest_invalid' : 'backup_failed';
      outcome = { status: 500, body: { ok: false, reason } };
    }

    await writeAtomic(
      publishDir,
      `job-${jobId}.result.json`,
      Buffer.from(JSON.stringify({ jobId, ...outcome.body, finishedAt: new Date().toISOString() }), 'utf8'),
      publishGid,
    ).catch(() => console.error('BACKUP_RESULT_PUBLISH_FAILED'));

    return outcome;
  }

  return http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/jobs') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'not_found' }));
        return;
      }
      if (!authorized(req.headers.authorization, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
        return;
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 4096) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, reason: 'payload_too_large' }));
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'invalid_json' }));
        return;
      }
      const keys = Object.keys(body ?? {});
      if (keys.length !== 1 || typeof body?.jobId !== 'string' || !HEX32.test(body.jobId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'invalid_job_id' }));
        return;
      }
      if (inFlight) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'lock_busy' }));
        return;
      }
      inFlight = true;

      if (mode === 'async') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: true }));
        void executeJob(body.jobId, shutdownSignal).finally(() => {
          inFlight = false;
        });
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) ac.abort();
      };
      res.once('close', onClose);
      try {
        const signal = shutdownSignal ? AbortSignal.any([ac.signal, shutdownSignal]) : ac.signal;
        const outcome = await executeJob(body.jobId, signal);
        if (!res.writableEnded) {
          res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outcome.body));
        }
      } finally {
        res.removeListener('close', onClose);
        inFlight = false;
      }
    } catch {
      if (!res.writableEnded) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'request_aborted' }));
      }
    }
  });
}

export function parsePublishGid(rawGid) {
  if (typeof rawGid !== 'string' || !/^\d+$/.test(rawGid)) {
    throw new Error('BACKUP_PUBLISH_GID 必须为纯数字 GID（fail-closed）');
  }
  const parsed = Number(rawGid);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed >= 0xffff_ffff) {
    throw new Error('BACKUP_PUBLISH_GID 必须是有效的非 root 组 ID');
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scriptPath = process.env.BACKUP_SCRIPT_PATH ?? '/opt/campus-ledger-backup/backup.sh';
  const envFile = process.env.BACKUP_ENV_FILE ?? '/etc/campus-ledger-backup/backup.env';
  if (process.argv[2] === '--recover') {
    const recovery = await recoverSource(scriptPath, envFile);
    if (recovery.code !== 0) console.error('BACKUP_SOURCE_RECOVERY_FAILED');
    process.exit(recovery.code);
  }
  const publishDir = process.env.BACKUP_PUBLISH_DIR ?? '';
  const backupRootDir = process.env.LEDGER_BACKUP_DIR ?? '';
  const listen = process.env.BACKUP_WORKER_LISTEN ?? '127.0.0.1:9455';
  const token = process.env.BACKUP_WORKER_TOKEN ?? '';
  const mode = process.env.BACKUP_WORKER_MODE === 'sync' ? 'sync' : 'async';
  const publishGid = parsePublishGid(process.env.BACKUP_PUBLISH_GID);
  const retentionDays = Number(process.env.BACKUP_PUBLISH_RETENTION_DAYS);
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error('BACKUP_PUBLISH_RETENTION_DAYS 必须明确设置为 1–3650 的整数');
  }
  const retentionMs = retentionDays * DAY_MS;
  const target = parseListenTarget(listen);
  const recovery = await recoverSource(scriptPath, envFile);
  if (recovery.code !== 0) throw new Error('BACKUP_SOURCE_RECOVERY_FAILED');
  const shutdown = new AbortController();
  const server = createWorkerServer({
    publishDir, backupRootDir, scriptPath, envFile, token, publishGid, mode, retentionMs, shutdownSignal: shutdown.signal,
  });
  const prune = () => prunePublishedBackups(publishDir, retentionMs).catch(() => console.error('BACKUP_PUBLICATION_PRUNE_FAILED'));
  await prune();
  const pruneTimer = setInterval(() => void prune(), 60_000).unref();
  const stop = () => {
    clearInterval(pruneTimer);
    shutdown.abort();
    server.close();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (target.kind === 'unix') {
    await unlink(target.socketPath).catch(() => undefined);
    server.listen(target.socketPath, async () => {
      if (publishGid !== undefined) await chown(target.socketPath, -1, publishGid).catch(() => undefined);
      await chmod(target.socketPath, 0o660).catch(() => undefined);
    });
  } else {
    server.listen(target.port, target.host);
  }
}
