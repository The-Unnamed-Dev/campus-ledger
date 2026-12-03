import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { constantTimeHexEqual, sha256Hex } from './backup-export-crypto.js';

const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const HEX32 = /^[a-f0-9]{32}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const HASH_CHUNK_BYTES = 64 * 1024;

function tolerateMissingFile(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null;
  throw error;
}

export interface PublishedBackupManifest {
  format: 1;
  kind: 'backup_bundle';
  jobId: string;
  artifactId: string;
  environment: string;
  recoveryPoint: string;
  manifestDigest: string;
  artifactDigest: string;
  artifactBytes: string;
  createdAt: string;
  expiresAt?: string;
}

export interface PublishedBackupJobResult {
  jobId: string;
  ok: boolean;
  environment?: string;
  recoveryPoint?: string;
  artifactId?: string;
  manifestDigest?: string;
  artifactDigest?: string;
  artifactBytes?: string;
  reason?: string;
  finishedAt?: string;
  expiresAt?: string;
}

export interface PublishedExportManifest {
  format: 1;
  kind: 'account_export';
  id: string;
  actorId: string;
  targetUserId: string;
  sha256: string;
  bytes: string;
  recordCount: number;
  expiresAt: string;
}

export class ArtifactIntegrityError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ArtifactIntegrityError';
  }
}

export function assertSafeSegment(segment: string): string {
  if (!SAFE_SEGMENT.test(segment) || segment === '.' || segment === '..' || segment.includes('..')) {
    throw new ArtifactIntegrityError('artifact_path_invalid');
  }
  return segment;
}

async function openRegularFileStrict(
  baseDir: string,
  relativeName: string,
): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number }> {
  if (!isAbsolute(baseDir)) throw new ArtifactIntegrityError('artifact_dir_invalid');
  const safeName = assertSafeSegment(relativeName);
  const baseStat = await lstat(baseDir).catch(tolerateMissingFile);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new ArtifactIntegrityError('artifact_dir_unavailable');
  }
  const canonicalBase = await realpath(baseDir);
  const candidate = join(baseDir, safeName);
  const targetStat = await lstat(candidate).catch(tolerateMissingFile);
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new ArtifactIntegrityError('artifact_missing_or_unsafe');
  }
  const canonicalTarget = await realpath(candidate);
  const sep = process.platform === 'win32' ? '\\' : '/';
  const expectedPrefix = canonicalBase.endsWith(sep) ? canonicalBase : `${canonicalBase}${sep}`;
  if (!canonicalTarget.startsWith(expectedPrefix) || dirname(canonicalTarget) !== canonicalBase) {
    throw new ArtifactIntegrityError('artifact_path_escaped');
  }
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(canonicalTarget, fsConstants.O_RDONLY | noFollowFlag);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ArtifactIntegrityError('artifact_missing_or_unsafe');
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readRegularFileStrict(baseDir: string, relativeName: string): Promise<Buffer> {
  const { handle } = await openRegularFileStrict(baseDir, relativeName);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * 分块流式校验固定文件 SHA-256 后直接返回绑定同一 inode 的可读流，避免整包读入堆内存。
 */
async function verifyAndOpenReadStream(
  baseDir: string,
  relativeName: string,
  expectedDigest: string,
  expectedBytes: string,
): Promise<{ stream: Readable; bytes: number }> {
  const { handle, size } = await openRegularFileStrict(baseDir, relativeName);
  let transferOwnership = false;
  try {
    if (String(size) !== expectedBytes) {
      throw new ArtifactIntegrityError('artifact_digest_mismatch');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(HASH_CHUNK_BYTES, size - offset), offset);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== size || !constantTimeHexEqual(hash.digest('hex'), expectedDigest)) {
      throw new ArtifactIntegrityError('artifact_digest_mismatch');
    }
    const stream = handle.createReadStream({ start: 0, autoClose: true });
    transferOwnership = true;
    return { stream, bytes: size };
  } finally {
    if (!transferOwnership) {
      await handle.close().catch(() => undefined);
    }
  }
}

export async function writeAtomicFile(dir: string, filename: string, content: Buffer): Promise<void> {
  assertSafeSegment(filename);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ArtifactIntegrityError('artifact_dir_unsafe');
  }
  const tmpName = `.tmp.${filename}.${randomBytes(8).toString('hex')}`;
  const tmpPath = resolve(dir, tmpName);
  const finalPath = resolve(dir, filename);
  try {
    const handle = await open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, finalPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function removeRegularFileIfPresent(baseDir: string, filename: string): Promise<void> {
  assertSafeSegment(filename);
  const baseStat = await lstat(baseDir).catch(() => null);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return;
  const target = join(baseDir, filename);
  const stat = await lstat(target).catch(() => null);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ArtifactIntegrityError('artifact_unsafe_for_cleanup');
  }
  await unlink(target);
}

/**
 * 构造确定性的 POSIX ustar 归档（仅打包常规文件，不含路径穿越或符号链接）。
 */
export function packUstarArchive(entries: ReadonlyArray<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    assertSafeSegment(entry.name);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    if (nameBytes.length > 99) throw new Error('tar 成员名过长');
    const header = Buffer.alloc(512, 0);
    nameBytes.copy(header, 0);
    header.write('0000600\0', 100, 8, 'ascii');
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

function parseUstarHeader(header: Buffer): { name: string; size: number } | null {
  if (header.every((b) => b === 0)) return null;

  const checksumRaw = header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim();
  if (!/^[0-7]+$/.test(checksumRaw)) {
    throw new ArtifactIntegrityError('archive_corrupted_checksum');
  }
  const expectedChecksum = Number.parseInt(checksumRaw, 8);
  let actualChecksum = 0;
  for (let i = 0; i < 512; i++) {
    actualChecksum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  if (actualChecksum !== expectedChecksum) {
    throw new ArtifactIntegrityError('archive_corrupted_checksum');
  }

  const rawName = header.subarray(0, 100);
  const nul = rawName.indexOf(0);
  const name = rawName.subarray(0, nul === -1 ? 100 : nul).toString('utf8');
  const typeFlag = String.fromCharCode(header[156] ?? 0);
  if (typeFlag !== '0' && typeFlag !== '\0') {
    throw new ArtifactIntegrityError('archive_unsafe_member_type');
  }
  assertSafeSegment(name);

  const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
  if (!/^[0-7]+$/.test(sizeText)) {
    throw new ArtifactIntegrityError('archive_corrupted_size');
  }
  const size = Number.parseInt(sizeText, 8);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ArtifactIntegrityError('archive_corrupted_size');
  }
  return { name, size };
}

export function parseUstarArchive(archive: Buffer): Map<string, Buffer> {
  if (archive.length < 1024 || archive.length % 512 !== 0) {
    throw new ArtifactIntegrityError('archive_invalid_size');
  }
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const parsed = parseUstarHeader(archive.subarray(offset, offset + 512));
    offset += 512;
    if (!parsed) break;
    if (files.has(parsed.name)) {
      throw new ArtifactIntegrityError('archive_duplicate_member');
    }
    if (offset + parsed.size > archive.length) {
      throw new ArtifactIntegrityError('archive_corrupted_size');
    }
    files.set(parsed.name, archive.subarray(offset, offset + parsed.size));
    offset += Math.ceil(parsed.size / 512) * 512;
  }
  return files;
}

async function readAndVerifyBackupManifest(
  publishDir: string,
  expected: {
    jobId: string;
    artifactId: string;
    recoveryPoint: string;
    environment: string;
    manifestDigest: string;
    artifactDigest: string;
  },
): Promise<PublishedBackupManifest> {
  if (!HEX32.test(expected.artifactId)) throw new ArtifactIntegrityError('artifact_id_invalid');
  const manifestBuf = await readRegularFileStrict(publishDir, `${expected.artifactId}.manifest.json`);
  let manifest: PublishedBackupManifest | null;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8')) as PublishedBackupManifest;
  } catch {
    throw new ArtifactIntegrityError('manifest_parse_failed');
  }
  if (
    !manifest ||
    manifest.format !== 1 ||
    manifest.kind !== 'backup_bundle' ||
    manifest.jobId !== expected.jobId ||
    manifest.artifactId !== expected.artifactId ||
    manifest.recoveryPoint !== expected.recoveryPoint ||
    manifest.environment !== expected.environment ||
    !HEX64.test(manifest.manifestDigest) ||
    !HEX64.test(manifest.artifactDigest) ||
    !constantTimeHexEqual(manifest.manifestDigest, expected.manifestDigest) ||
    !constantTimeHexEqual(manifest.artifactDigest, expected.artifactDigest)
  ) {
    throw new ArtifactIntegrityError('manifest_mismatch');
  }
  return manifest;
}

export async function verifyBackupBundleIntegrity(
  publishDir: string,
  expected: {
    jobId: string;
    artifactId: string;
    recoveryPoint: string;
    environment: string;
    manifestDigest: string;
    artifactDigest: string;
  },
): Promise<bigint> {
  const manifest = await readAndVerifyBackupManifest(publishDir, expected);
  const { handle, size } = await openRegularFileStrict(publishDir, `${expected.artifactId}.tar`);
  try {
    if (String(size) !== manifest.artifactBytes) {
      throw new ArtifactIntegrityError('artifact_digest_mismatch');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let hashed = 0;
    while (hashed < size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(HASH_CHUNK_BYTES, size - hashed), hashed);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      hashed += bytesRead;
    }
    if (hashed !== size || !constantTimeHexEqual(hash.digest('hex'), expected.artifactDigest)) {
      throw new ArtifactIntegrityError('artifact_digest_mismatch');
    }
    if (size < 1024 || size % 512 !== 0) {
      throw new ArtifactIntegrityError('archive_invalid_size');
    }

    const seen = new Set<string>();
    let shaSumsBuf: Buffer | null = null;
    const headerBuf = Buffer.allocUnsafe(512);
    let offset = 0;
    while (offset + 512 <= size) {
      const { bytesRead } = await handle.read(headerBuf, 0, 512, offset);
      if (bytesRead !== 512) throw new ArtifactIntegrityError('archive_invalid_size');
      offset += 512;
      const parsed = parseUstarHeader(headerBuf);
      if (!parsed) break;
      if (seen.has(parsed.name)) {
        throw new ArtifactIntegrityError('archive_duplicate_member');
      }
      seen.add(parsed.name);
      if (offset + parsed.size > size) {
        throw new ArtifactIntegrityError('archive_corrupted_size');
      }
      if (parsed.name === 'SHA256SUMS') {
        if (parsed.size > 1024 * 1024) {
          throw new ArtifactIntegrityError('manifest_invalid');
        }
        shaSumsBuf = Buffer.allocUnsafe(parsed.size);
        let readTotal = 0;
        while (readTotal < parsed.size) {
          const part = await handle.read(shaSumsBuf, readTotal, parsed.size - readTotal, offset + readTotal);
          if (part.bytesRead === 0) throw new ArtifactIntegrityError('archive_corrupted_size');
          readTotal += part.bytesRead;
        }
      }
      offset += Math.ceil(parsed.size / 512) * 512;
    }

    if (
      !shaSumsBuf ||
      !seen.has('manifest') ||
      !seen.has('database.sql.gpg') ||
      !seen.has('avatars.tar.gpg')
    ) {
      throw new ArtifactIntegrityError('archive_incomplete');
    }
    if (!constantTimeHexEqual(sha256Hex(shaSumsBuf), expected.manifestDigest)) {
      throw new ArtifactIntegrityError('inner_manifest_digest_mismatch');
    }
    return BigInt(size);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function openVerifiedBackupBundleStream(
  publishDir: string,
  expected: {
    jobId: string;
    artifactId: string;
    recoveryPoint: string;
    environment: string;
    manifestDigest: string;
    artifactDigest: string;
  },
): Promise<{ stream: Readable; bytes: number }> {
  const manifest = await readAndVerifyBackupManifest(publishDir, expected);
  return verifyAndOpenReadStream(
    publishDir,
    `${expected.artifactId}.tar`,
    expected.artifactDigest,
    manifest.artifactBytes,
  );
}

export async function readBackupJobResult(publishDir: string, jobId: string): Promise<PublishedBackupJobResult | null> {
  if (!HEX32.test(jobId)) return null;
  try {
    const raw = await readRegularFileStrict(publishDir, `job-${jobId}.result.json`);
    const parsed = JSON.parse(raw.toString('utf8')) as PublishedBackupJobResult;
    if (!parsed || parsed.jobId !== jobId || typeof parsed.ok !== 'boolean') return null;
    return parsed;
  } catch (error) {
    if (error instanceof ArtifactIntegrityError || error instanceof SyntaxError) return null;
    return tolerateMissingFile(error as NodeJS.ErrnoException);
  }
}

export async function findPublishedBackupManifest(
  publishDir: string,
  jobId: string,
): Promise<PublishedBackupJobResult | null> {
  const names = await readdir(publishDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const name of names) {
    const artifactId = /^([a-f0-9]{32})\.manifest\.json$/.exec(name)?.[1];
    if (!artifactId) continue;
    try {
      const raw = await readRegularFileStrict(publishDir, name);
      const manifest = JSON.parse(raw.toString('utf8')) as PublishedBackupManifest | null;
      if (manifest?.format === 1 && manifest.kind === 'backup_bundle' &&
          manifest.jobId === jobId && manifest.artifactId === artifactId) {
        return { ...manifest, ok: true };
      }
    } catch (error) {
      if (!(error instanceof ArtifactIntegrityError || error instanceof SyntaxError) &&
          (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}

export async function backupPublicationIsAbsent(publishDir: string, jobId: string, artifactId: string): Promise<boolean> {
  if (!HEX32.test(jobId) || !HEX32.test(artifactId)) throw new ArtifactIntegrityError('artifact_id_invalid');
  const directory = await lstat(publishDir);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new ArtifactIntegrityError('artifact_dir_unsafe');
  const names = [`${artifactId}.tar`, `${artifactId}.manifest.json`, `job-${jobId}.result.json`];
  const present = await Promise.all(names.map((name) => lstat(join(publishDir, name)).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  )));
  return present.every((exists) => !exists);
}

export async function readVerifiedBackupBundle(
  publishDir: string,
  expected: {
    jobId: string;
    artifactId: string;
    recoveryPoint: string;
    environment: string;
    manifestDigest: string;
    artifactDigest: string;
  },
): Promise<Buffer> {
  const manifest = await readAndVerifyBackupManifest(publishDir, expected);
  const bundle = await readRegularFileStrict(publishDir, `${expected.artifactId}.tar`);
  const actualDigest = sha256Hex(bundle);
  if (!constantTimeHexEqual(actualDigest, expected.artifactDigest) || String(bundle.length) !== manifest.artifactBytes) {
    throw new ArtifactIntegrityError('artifact_digest_mismatch');
  }
  const members = parseUstarArchive(bundle);
  const shaSumsBuf = members.get('SHA256SUMS');
  if (!shaSumsBuf || !members.has('manifest') || !members.has('database.sql.gpg') || !members.has('avatars.tar.gpg')) {
    throw new ArtifactIntegrityError('archive_incomplete');
  }
  if (!constantTimeHexEqual(sha256Hex(shaSumsBuf), expected.manifestDigest)) {
    throw new ArtifactIntegrityError('inner_manifest_digest_mismatch');
  }
  return bundle;
}

export async function writePublishedExportFiles(
  exportDir: string,
  manifest: PublishedExportManifest,
  ciphertext: Buffer,
): Promise<void> {
  await writeAtomicFile(exportDir, `${manifest.id}.enc`, ciphertext);
  await writeAtomicFile(exportDir, `${manifest.id}.manifest.json`, Buffer.from(JSON.stringify(manifest), 'utf8'));
}

export async function openVerifiedExportCiphertextStream(
  exportDir: string,
  expected: {
    id: string;
    actorId: string;
    targetUserId: string;
    artifactDigest: string;
    now: Date;
  },
): Promise<{ stream: Readable; bytes: number }> {
  if (!HEX32.test(expected.id)) throw new ArtifactIntegrityError('export_id_invalid');
  const manifestBuf = await readRegularFileStrict(exportDir, `${expected.id}.manifest.json`);
  let manifest: PublishedExportManifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8')) as PublishedExportManifest;
  } catch {
    throw new ArtifactIntegrityError('manifest_parse_failed');
  }
  if (
    manifest.format !== 1 ||
    manifest.kind !== 'account_export' ||
    manifest.id !== expected.id ||
    manifest.actorId !== expected.actorId ||
    manifest.targetUserId !== expected.targetUserId ||
    !HEX64.test(manifest.sha256) ||
    !constantTimeHexEqual(manifest.sha256, expected.artifactDigest)
  ) {
    throw new ArtifactIntegrityError('manifest_mismatch');
  }
  const expiresAt = new Date(manifest.expiresAt);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= expected.now) {
    throw new ArtifactIntegrityError('export_expired');
  }
  return verifyAndOpenReadStream(exportDir, `${expected.id}.enc`, expected.artifactDigest, manifest.bytes);
}

export async function readVerifiedExportCiphertext(
  exportDir: string,
  expected: {
    id: string;
    actorId: string;
    targetUserId: string;
    artifactDigest: string;
    now: Date;
  },
): Promise<Buffer> {
  const { stream } = await openVerifiedExportCiphertextStream(exportDir, expected);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function deleteExportArtifactFiles(exportDir: string, id: string): Promise<void> {
  if (!HEX32.test(id)) return;
  await removeRegularFileIfPresent(exportDir, `${id}.enc`);
  await removeRegularFileIfPresent(exportDir, `${id}.manifest.json`);
}

export async function deleteStaleExportTempFiles(exportDir: string, cutoff: Date): Promise<void> {
  const dir = await lstat(exportDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!dir) return;
  if (dir.isSymbolicLink() || !dir.isDirectory()) throw new ArtifactIntegrityError('artifact_dir_unsafe');
  for (const name of await readdir(exportDir)) {
    if (!/^\.tmp\.[a-f0-9]{32}\.(?:enc|manifest\.json)\.[a-f0-9]{16}$/.test(name)) continue;
    const stat = await lstat(join(exportDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat?.isFile() && stat.mtimeMs <= cutoff.getTime()) await removeRegularFileIfPresent(exportDir, name);
  }
}
