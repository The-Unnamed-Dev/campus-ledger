import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { jest } from '@jest/globals';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AuthStore } from '../src/auth/auth-store.js';
import { SessionService } from '../src/auth/session.service.js';
import { configureApp } from '../src/bootstrap.js';
import { ConfigValidationError, loadConfig } from '../src/config/env.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { BackupExportService } from '../src/backup-export/backup-export.service.js';
import { DownloadAuditJournal } from '../src/backup-export/download-audit-journal.js';
import {
  BACKUP_EXPORT_CLOCK,
  BACKUP_WORKER_CLIENT,
  type BackupWorkerClient,
  type BackupWorkerResult,
} from '../src/backup-export/backup-export.types.js';
import { decodeMasterKey, openAccountExport, sealAccountExport, sha256Hex } from '../src/backup-export/backup-export-crypto.js';
import {
  ArtifactIntegrityError,
  assertSafeSegment,
  packUstarArchive,
  parseUstarArchive,
  readVerifiedBackupBundle,
  readVerifiedExportCiphertext,
  verifyBackupBundleIntegrity,
  writeAtomicFile,
} from '../src/backup-export/backup-export-storage.js';
import { HttpBackupWorkerClient } from '../src/backup-export/backup-worker.client.js';

const admin1 = '1'.repeat(32);
const admin2 = '2'.repeat(32);
const alice = '3'.repeat(32);
const missing = '5'.repeat(32);

const tokenFor = () => randomBytes(32).toString('base64url');
const tokens = new Map([admin1, admin2, alice].map((id) => [id, tokenFor()]));
const bearer = (id: string) => `Bearer ${tokens.get(id)}`;

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '8080',
  DATABASE_URL: 'mysql://user:pw@127.0.0.1:3306/db',
} as NodeJS.ProcessEnv;

describe('受控备份与账户导出 配置、加密、存储与 CLI', () => {
  it('校验 BACKUP_* 配置并拒绝非回环 worker、孤立配置与非法的加密密钥', () => {
    const key = randomBytes(32).toString('base64url');
    const dir = join(tmpdir(), 'cl-backup-cfg');
    const cfg = loadConfig({
      ...baseEnv,
      BACKUP_PUBLISH_DIR: dir,
      BACKUP_WORKER_URL: 'http://127.0.0.1:9455/jobs',
      BACKUP_WORKER_TOKEN: 'worker-secret-token-1234',
      BACKUP_EXPORT_DIR: dir,
      BACKUP_EXPORT_ENCRYPTION_KEY: key,
    });
    expect(cfg.backupExport?.publishDir).toBe(dir);
    expect(cfg.backupExport?.workerTimeoutMs).toBe(30000);

    const triggerOnly = loadConfig({
      ...baseEnv,
      BACKUP_PUBLISH_DIR: dir,
      BACKUP_WORKER_URL: 'http://127.0.0.1:9455/jobs',
      BACKUP_WORKER_TOKEN: 'worker-secret-token-1234',
    });
    expect(triggerOnly.backupExport?.workerUrl).toBe('http://127.0.0.1:9455/jobs');
    expect(triggerOnly.backupExport?.auditDir).toBeUndefined();

    expect(() =>
      loadConfig({
        ...baseEnv,
        BACKUP_WORKER_URL: 'https://evil.example/jobs',
        BACKUP_WORKER_TOKEN: 'worker-secret-token-1234',
        BACKUP_PUBLISH_DIR: dir,
        BACKUP_EXPORT_ENCRYPTION_KEY: 'too-short',
        BACKUP_EXPORT_DIR: 'relative/path',
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      loadConfig({
        ...baseEnv,
        BACKUP_WORKER_URL: 'http://127.0.0.1:9455/jobs',
        BACKUP_PUBLISH_DIR: dir,
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      loadConfig({
        ...baseEnv,
        BACKUP_EXPORT_DIR: dir,
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      loadConfig({
        ...baseEnv,
        BACKUP_WORKER_TOKEN: 'worker-secret-token-1234',
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      loadConfig({
        ...baseEnv,
        BACKUP_WORKER_TIMEOUT_MS: '5000',
      }),
    ).toThrow(ConfigValidationError);
  });

  it('AES-256-GCM 密文绑定 AAD，篡改密文或 AAD 均解密失败', () => {
    const masterKey = decodeMasterKey(randomBytes(32).toString('base64url'));
    const aad = 'campus-ledger:account-export:v1:job1:admin1:alice';
    const sealed = sealAccountExport(Buffer.from('{"ok":true}', 'utf8'), masterKey, aad);
    expect(openAccountExport(sealed, masterKey, aad).toString('utf8')).toBe('{"ok":true}');
    expect(() => openAccountExport(sealed, masterKey, 'wrong-aad')).toThrow();
    const tampered = Buffer.from(sealed);
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0xff;
    expect(() => openAccountExport(tampered, masterKey, aad)).toThrow();
  });

  it('拒绝非法路径段、篡改清单、过期导出与符号链接', async () => {
    expect(() => assertSafeSegment('../escape')).toThrow(ArtifactIntegrityError);
    expect(() => assertSafeSegment('a/b')).toThrow(ArtifactIntegrityError);

    const scratch = await mkdtemp(join(tmpdir(), 'cl-backup-storage-'));
    try {
      const bundle = packUstarArchive([
        { name: 'manifest', content: Buffer.from('format=1\n') },
        { name: 'SHA256SUMS', content: Buffer.from('abc\n') },
        { name: 'database.sql.gpg', content: Buffer.from('enc-db') },
        { name: 'avatars.tar.gpg', content: Buffer.from('enc-av') },
      ]);
      const parsed = parseUstarArchive(bundle);
      expect(parsed.get('database.sql.gpg')?.toString('utf8')).toBe('enc-db');

      const aid = 'a'.repeat(32);
      const jid = 'b'.repeat(32);
      const mDigest = sha256Hex(Buffer.from('abc\n'));
      const aDigest = sha256Hex(bundle);
      await writeAtomicFile(scratch, `${aid}.tar`, bundle);
      await writeAtomicFile(
        scratch,
        `${aid}.manifest.json`,
        Buffer.from(
          JSON.stringify({
            format: 1,
            kind: 'backup_bundle',
            jobId: jid,
            artifactId: aid,
            environment: 'test',
            recoveryPoint: '20261201T000000Z-abcdef123456',
            manifestDigest: mDigest,
            artifactDigest: aDigest,
            artifactBytes: String(bundle.length),
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        ),
      );
      const read = await readVerifiedBackupBundle(scratch, {
        jobId: jid,
        artifactId: aid,
        recoveryPoint: '20261201T000000Z-abcdef123456',
        environment: 'test',
        manifestDigest: mDigest,
        artifactDigest: aDigest,
      });
      expect(read.equals(bundle)).toBe(true);

      await expect(
        readVerifiedBackupBundle(scratch, {
          jobId: jid,
          artifactId: aid,
          recoveryPoint: '20261201T000000Z-abcdef123456',
          environment: 'test',
          manifestDigest: mDigest,
          artifactDigest: '0'.repeat(64),
        }),
      ).rejects.toMatchObject({ reason: 'manifest_mismatch' });

      // 验证 >= 1 MiB 归档同样严格校验 ustar 结构与内层 SHA256SUMS，0 字节归档同样拒绝
      const bigAid = 'd'.repeat(32);
      const bigDb = Buffer.alloc(1_200_000, 0x41);
      const bigManifest = Buffer.from('format=1\n');
      const bigAv = Buffer.from('enc-av');
      const bigSums = Buffer.from(`${sha256Hex(bigManifest)}  manifest\n${sha256Hex(bigDb)}  database.sql.gpg\n`);
      const bigBundle = packUstarArchive([
        { name: 'manifest', content: bigManifest },
        { name: 'SHA256SUMS', content: bigSums },
        { name: 'database.sql.gpg', content: bigDb },
        { name: 'avatars.tar.gpg', content: bigAv },
      ]);
      await writeAtomicFile(scratch, `${bigAid}.tar`, bigBundle);
      await writeAtomicFile(
        scratch,
        `${bigAid}.manifest.json`,
        Buffer.from(
          JSON.stringify({
            format: 1,
            kind: 'backup_bundle',
            jobId: jid,
            artifactId: bigAid,
            environment: 'test',
            recoveryPoint: '20261201T000000Z-abcdef123456',
            manifestDigest: sha256Hex(bigSums),
            artifactDigest: sha256Hex(bigBundle),
            artifactBytes: String(bigBundle.length),
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        ),
      );
      await expect(
        verifyBackupBundleIntegrity(scratch, {
          jobId: jid,
          artifactId: bigAid,
          recoveryPoint: '20261201T000000Z-abcdef123456',
          environment: 'test',
          manifestDigest: sha256Hex(bigSums),
          artifactDigest: sha256Hex(bigBundle),
        }),
      ).resolves.toBe(BigInt(bigBundle.length));

      await expect(
        verifyBackupBundleIntegrity(scratch, {
          jobId: jid,
          artifactId: bigAid,
          recoveryPoint: '20261201T000000Z-abcdef123456',
          environment: 'test',
          manifestDigest: 'f'.repeat(64),
          artifactDigest: sha256Hex(bigBundle),
        }),
      ).rejects.toMatchObject({ reason: 'manifest_mismatch' });

      // 即使外部 manifest 与外层 SHA-256 都被伪造，> 1 MiB 仍必须检出内层 SHA256SUMS 摘要不一致
      const tamperedSumsBundle = packUstarArchive([
        { name: 'manifest', content: bigManifest },
        { name: 'SHA256SUMS', content: Buffer.from('tampered-sums\n') },
        { name: 'database.sql.gpg', content: bigDb },
        { name: 'avatars.tar.gpg', content: bigAv },
      ]);
      const tAid = 'e'.repeat(32);
      await writeAtomicFile(scratch, `${tAid}.tar`, tamperedSumsBundle);
      await writeAtomicFile(
        scratch,
        `${tAid}.manifest.json`,
        Buffer.from(
          JSON.stringify({
            format: 1,
            kind: 'backup_bundle',
            jobId: jid,
            artifactId: tAid,
            environment: 'test',
            recoveryPoint: '20261201T000000Z-abcdef123456',
            manifestDigest: sha256Hex(bigSums),
            artifactDigest: sha256Hex(tamperedSumsBundle),
            artifactBytes: String(tamperedSumsBundle.length),
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        ),
      );
      await expect(
        verifyBackupBundleIntegrity(scratch, {
          jobId: jid,
          artifactId: tAid,
          recoveryPoint: '20261201T000000Z-abcdef123456',
          environment: 'test',
          manifestDigest: sha256Hex(bigSums),
          artifactDigest: sha256Hex(tamperedSumsBundle),
        }),
      ).rejects.toMatchObject({ reason: 'inner_manifest_digest_mismatch' });

      // 0 字节归档同样被明确拒绝
      const zeroAid = 'f'.repeat(32);
      await writeAtomicFile(scratch, `${zeroAid}.tar`, Buffer.alloc(0));
      await writeAtomicFile(
        scratch,
        `${zeroAid}.manifest.json`,
        Buffer.from(
          JSON.stringify({
            format: 1,
            kind: 'backup_bundle',
            jobId: jid,
            artifactId: zeroAid,
            environment: 'test',
            recoveryPoint: '20261201T000000Z-abcdef123456',
            manifestDigest: sha256Hex(Buffer.alloc(0)),
            artifactDigest: sha256Hex(Buffer.alloc(0)),
            artifactBytes: '0',
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        ),
      );
      await expect(
        verifyBackupBundleIntegrity(scratch, {
          jobId: jid,
          artifactId: zeroAid,
          recoveryPoint: '20261201T000000Z-abcdef123456',
          environment: 'test',
          manifestDigest: sha256Hex(Buffer.alloc(0)),
          artifactDigest: sha256Hex(Buffer.alloc(0)),
        }),
      ).rejects.toMatchObject({ reason: 'archive_invalid_size' });

      // 尝试用符号链接替换清单文件：仅把 symlink 系统调用包在 EPERM 判定中，断言必须留在外部执行。
      const linkId = 'c'.repeat(32);
      await writeFile(join(scratch, `${linkId}.real`), '{}');
      let symlinkCreated = false;
      try {
        await symlink(join(scratch, `${linkId}.real`), join(scratch, `${linkId}.manifest.json`));
        symlinkCreated = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      }
      if (symlinkCreated) {
        await expect(
          readVerifiedExportCiphertext(scratch, {
            id: linkId,
            actorId: admin1,
            targetUserId: alice,
            artifactDigest: '0'.repeat(64),
            now: new Date(),
          }),
        ).rejects.toMatchObject({ reason: 'artifact_missing_or_unsafe' });
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('HttpBackupWorkerClient 对接本地回环受限 worker，处理成功、锁冲突与拒绝非授权', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'cl-backup-worker-'));
    let mode: 'ok' | 'busy' | 'bad_json' | 'partial' = 'ok';
    const workerServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/jobs') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== 'Bearer secret-worker-token-12345') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, reason: 'backup_failed' }));
        return;
      }
      req.resume();
      if (mode === 'busy') {
        res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, reason: 'lock_busy' }));
        return;
      }
      if (mode === 'bad_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('not-json');
        return;
      }
      if (mode === 'partial') {
        res.writeHead(202, { 'Content-Length': 100 });
        res.write('{"ok":true,');
        setImmediate(() => res.destroy());
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          environment: 'test',
          recoveryPoint: '20261201T000000Z-abcdef123456',
          artifactId: 'a'.repeat(32),
          manifestDigest: 'b'.repeat(64),
          artifactDigest: 'c'.repeat(64),
          artifactBytes: '1024',
        }),
      );
    });
    await new Promise<void>((r) => workerServer.listen(0, '127.0.0.1', r));
    try {
      const addr = workerServer.address() as { port: number };
      const makeClient = (token: string) =>
        new HttpBackupWorkerClient({
          nodeEnv: 'test',
          port: 8080,
          dbReadyTimeoutMs: 2000,
          db: {
            host: '127.0.0.1',
            port: 3306,
            user: 'u',
            password: 'p',
            database: 'd',
            connectTimeoutMs: 1000,
            acquireTimeoutMs: 1500,
            poolSize: 2,
            socketTimeoutMs: 30000,
          },
          backupExport: {
            publishDir: scratch,
            workerUrl: `http://127.0.0.1:${addr.port}/jobs`,
            workerToken: token,
            workerTimeoutMs: 5000,
          },
        });

      const okRes = await makeClient('secret-worker-token-12345').triggerBackup('a'.repeat(32));
      expect(okRes.ok).toBe(true);

      expect(await makeClient('wrong-token-12345678').triggerBackup('a'.repeat(32))).toEqual({
        ok: false,
        reason: 'backup_failed',
      });

      mode = 'busy';
      expect(await makeClient('secret-worker-token-12345').triggerBackup('a'.repeat(32))).toEqual({
        ok: false,
        reason: 'lock_busy',
      });

      mode = 'bad_json';
      expect(await makeClient('secret-worker-token-12345').triggerBackup('a'.repeat(32))).toEqual({
        ok: false,
        reason: 'manifest_invalid',
      });
      mode = 'partial';
      expect(await makeClient('secret-worker-token-12345').triggerBackup('a'.repeat(32))).toEqual({
        ok: false,
        reason: 'worker_unavailable',
        outcomeUnknown: true,
      });
    } finally {
      await new Promise<void>((r) => workerServer.close(() => r()));
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('受控备份与账户导出 HTTP 契约', () => {
  let app: INestApplication;
  let scratchDir: string;
  let publishDir: string;
  let exportDir: string;
  let exportKey: string;
  let clockNow: Date;
  let workerBehavior: (jobId: string) => Promise<BackupWorkerResult>;

  interface MemUser {
    id: string;
    account: string;
    role: string;
    enabled: boolean;
    passwordHash: string;
  }
  interface MemPerm {
    userId: string;
    backupRead: boolean;
    backupTrigger: boolean;
    accountExport: boolean;
  }
  let users: MemUser[];
  let perms: MemPerm[];
  let backupJobs: Array<Record<string, unknown>>;
  let exportJobs: Array<Record<string, unknown>>;
  let audits: Array<Record<string, unknown>>;
  let loseExportCommitReceipt: boolean;
  let failDownloadAudit: 'succeeded' | 'failed' | null;
  let store: AuthStore;
  let ledgerEntries: Array<{
    id: string;
    userId: string;
    occurredOn: Date;
    direction: string;
    amountMinor: bigint;
    category: { name: string } | null;
    merchant: string;
    note: string;
  }>;

  const sortRows = (rows: Array<Record<string, unknown>>, orderBy?: Array<Record<string, 'asc' | 'desc'>>) => {
    const dir = orderBy?.[0]?.createdAt === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const ta = (a.createdAt as Date).getTime();
      const tb = (b.createdAt as Date).getTime();
      if (ta !== tb) return (ta - tb) * dir;
      return String(a.id).localeCompare(String(b.id)) * dir;
    });
  };

  const matchCursorOr = (row: Record<string, unknown>, orList: Array<Record<string, unknown>>) =>
    orList.some((cond) => {
      const cLt = (cond.createdAt as { lt?: Date } | undefined)?.lt;
      if (cLt instanceof Date && !cond.id) {
        return (row.createdAt as Date).getTime() < cLt.getTime();
      }
      const cEq = cond.createdAt;
      const idLt = (cond.id as { lt?: string } | undefined)?.lt;
      if (cEq instanceof Date && idLt !== undefined) {
        return (row.createdAt as Date).getTime() === cEq.getTime() && String(row.id) < idLt;
      }
      return false;
    });

  const makeTx = () => ({
    $queryRaw: async () => [],
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => users.find((u) => u.id === where.id) ?? null,
    },
    adminBackupPermission: {
      findUnique: async ({ where }: { where: { userId: string } }) => perms.find((p) => p.userId === where.userId) ?? null,
    },
    backupJob: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; actorId_keyHash?: { actorId: string; keyHash: string } };
      }) =>
        backupJobs.find((j) =>
          where.id
            ? j.id === where.id
            : j.actorId === where.actorId_keyHash?.actorId && j.keyHash === where.actorId_keyHash?.keyHash,
        ) ?? null,
      findFirst: async ({ where }: { where: { id?: string } }) =>
        backupJobs.find((j) => !where.id || j.id === where.id) ?? null,
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where?: { state?: string | { in?: string[] }; expiresAt?: { lte: Date }; id?: { gt: string }; OR?: Array<Record<string, unknown>> };
        orderBy?: Array<Record<string, 'asc' | 'desc'>>;
        take?: number;
      }) => {
        let rows = [...backupJobs];
        const state = where?.state;
        if (typeof state === 'string') rows = rows.filter((j) => j.state === state);
        else if (state?.in) rows = rows.filter((j) => state.in!.includes(String(j.state)));
        if (where?.expiresAt) rows = rows.filter((j) => j.expiresAt instanceof Date && j.expiresAt <= where.expiresAt!.lte);
        if (where?.id) rows = rows.filter((j) => String(j.id) > where.id!.gt);
        if (where?.OR) rows = rows.filter((j) => matchCursorOr(j, where.OR!));
        return sortRows(rows, orderBy).slice(0, take ?? undefined);
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          environment: null,
          recoveryPoint: null,
          artifactId: null,
          manifestDigest: null,
          artifactDigest: null,
          artifactBytes: null,
          reason: null,
          startedAt: null,
          finishedAt: null,
          ...data,
        };
        backupJobs.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = backupJobs.find((j) => j.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; state?: string | { in?: string[] }; expiresAt?: { lte: Date } };
        data: Record<string, unknown>;
      }) => {
        const row = backupJobs.find((j) => {
          if (j.id !== where.id) return false;
          const state = where.state;
          if (typeof state === 'string' ? j.state !== state : state?.in && !state.in.includes(String(j.state))) return false;
          return !where.expiresAt || (j.expiresAt instanceof Date && j.expiresAt <= where.expiresAt.lte);
        });
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    accountExportJob: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; actorId_keyHash?: { actorId: string; keyHash: string } };
      }) =>
        exportJobs.find((j) =>
          where.id
            ? j.id === where.id
            : j.actorId === where.actorId_keyHash?.actorId && j.keyHash === where.actorId_keyHash?.keyHash,
        ) ?? null,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        exportJobs.find((j) => {
          if (where.id && j.id !== where.id) return false;
          if (where.actorId && j.actorId !== where.actorId) return false;
          const st = where.state as { in?: string[] } | undefined;
          if (st?.in && !st.in.includes(String(j.state))) return false;
          return true;
        }) ?? null,
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where?: {
          actorId?: string;
          state?: { in?: string[] };
          createdAt?: { lte?: Date };
          OR?: Array<Record<string, unknown>>;
        };
        orderBy?: Array<Record<string, 'asc' | 'desc'>>;
        take?: number;
      }) => {
        let rows = [...exportJobs];
        if (where?.actorId) rows = rows.filter((j) => j.actorId === where.actorId);
        if (where?.state?.in) rows = rows.filter((j) => where.state!.in!.includes(String(j.state)));
        if (where?.createdAt?.lte) {
          rows = rows.filter((j) => (j.createdAt as Date).getTime() <= where.createdAt!.lte!.getTime());
        }
        if (where?.OR) {
          const isCleanupQuery = where.OR.some((c) => 'state' in c || 'expiresAt' in c || 'cleanedAt' in c);
          rows = isCleanupQuery
            ? rows.filter(
                (j) =>
                  (j.state === 'succeeded' && j.expiresAt instanceof Date && j.expiresAt <= clockNow) ||
                  (j.state === 'expired' && j.cleanedAt === null),
              )
            : rows.filter((j) => matchCursorOr(j, where.OR!));
        }
        return sortRows(rows, orderBy).slice(0, take ?? undefined);
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          recordCount: null,
          artifactDigest: null,
          artifactBytes: null,
          reason: null,
          finishedAt: null,
          expiresAt: null,
          cleanedAt: null,
          ...data,
        };
        exportJobs.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = exportJobs.find((j) => j.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; cleanedAt?: null; state?: string | { in?: string[] } };
        data: Record<string, unknown>;
      }) => {
        const row = exportJobs.find((j) => {
          if (j.id !== where.id) return false;
          if (where.cleanedAt === null && j.cleanedAt !== null) return false;
          if (typeof where.state === 'string' && j.state !== where.state) return false;
          if (typeof where.state === 'object' && where.state?.in && !where.state.in.includes(String(j.state))) {
            return false;
          }
          return true;
        });
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    ledgerEntry: {
      findMany: async ({
        where,
        take,
      }: {
        where: { userId: string; occurredOn: { gte: Date; lte: Date } };
        take?: number;
      }) =>
        ledgerEntries
          .filter(
            (e) =>
              e.userId === where.userId &&
              e.occurredOn >= where.occurredOn.gte &&
              e.occurredOn <= where.occurredOn.lte,
          )
          .slice(0, take ?? undefined)
          .map((e) => ({
            occurredOn: e.occurredOn,
            direction: e.direction,
            amountMinor: e.amountMinor,
            category: e.category,
          })),
    },
    backupExportAudit: {
      findUnique: async ({ where }: { where: { id: string } }) => audits.find((a) => a.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (failDownloadAudit && ['backup_download', 'export_download'].includes(String(data.action)) && data.outcome === failDownloadAudit) {
          failDownloadAudit = null;
          throw new Error('audit_database_disconnected');
        }
        audits.push(data);
        return data;
      },
      findFirst: async ({ where }: { where: { id: string; OR?: Array<{ scope: string; actorId?: string; targetUserId?: string }> } }) => {
        const row = audits.find((a) => a.id === where.id);
        if (!row) return null;
        if (where.OR) {
          const ok = where.OR.some(
            (cond) =>
              row.scope === cond.scope &&
              (cond.actorId === undefined || row.actorId === cond.actorId) &&
              (cond.targetUserId === undefined || row.targetUserId === cond.targetUserId),
          );
          if (!ok) return null;
        }
        return row;
      },
      findMany: async ({
        where,
        take,
      }: {
        where?: {
          OR?: Array<{ scope: string; actorId?: string; targetUserId?: string }>;
          AND?: Array<Record<string, unknown>>;
        };
        take?: number;
      }) => {
        const scopeOr =
          where?.OR ??
          (where?.AND?.[0] as { OR?: Array<{ scope: string; actorId?: string; targetUserId?: string }> } | undefined)?.OR;
        const cursorOr = (where?.AND?.[1] as { OR?: Array<Record<string, unknown>> } | undefined)?.OR;
        let rows = [...audits];
        if (scopeOr) {
          rows = rows.filter((a) =>
            scopeOr.some(
              (cond) =>
                a.scope === cond.scope &&
                (cond.actorId === undefined || a.actorId === cond.actorId) &&
                (cond.targetUserId === undefined || a.targetUserId === cond.targetUserId),
            ),
          );
        }
        if (cursorOr) {
          rows = rows.filter((a) => matchCursorOr(a, cursorOr));
        }
        return sortRows(rows).slice(0, take ?? undefined);
      },
    },
  });

  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    scratchDir = await mkdtemp(join(tmpdir(), 'cl-backup-http-'));
    publishDir = join(scratchDir, 'published');
    exportDir = join(scratchDir, 'exports');
    exportKey = randomBytes(32).toString('base64url');

    for (const [k, v] of Object.entries({
      BACKUP_PUBLISH_DIR: publishDir,
      BACKUP_WORKER_URL: 'http://127.0.0.1:19455/jobs',
      BACKUP_WORKER_TOKEN: 'worker-secret-token-1234',
      BACKUP_EXPORT_DIR: exportDir,
      BACKUP_EXPORT_ENCRYPTION_KEY: exportKey,
    })) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }

    clockNow = new Date('2026-12-01T00:00:00.000Z');
    const fakeWorker: BackupWorkerClient = {
      triggerBackup: (jobId) => workerBehavior(jobId),
    };
    const fakeStore = {
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => {
        const running = exportJobs?.find((job) => job.state === 'running');
        const result = await fn(makeTx());
        if (loseExportCommitReceipt && running?.state === 'succeeded') {
          loseExportCommitReceipt = false;
          throw new Error('export_commit_receipt_disconnected');
        }
        return result;
      },
    };
    const fakePrisma = {
      $transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
      backupJob: { findMany: async (args: Parameters<ReturnType<typeof makeTx>['backupJob']['findMany']>[0]) => makeTx().backupJob.findMany(args) },
      accountExportJob: { findMany: async (args: Parameters<ReturnType<typeof makeTx>['accountExportJob']['findMany']>[0]) => makeTx().accountExportJob.findMany(args) },
      onModuleDestroy: async () => undefined,
    };
    const fakeSessions = {
      authenticate: async (token: string) => {
        for (const [userId, expected] of tokens) {
          if (expected === token) return { userId, sessionId: `sess-${userId}` };
        }
        throw new Error('bad token');
      },
      authorizeRead: async () => undefined,
      authorizeWrite: async () => undefined,
    };

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthStore)
      .useValue(fakeStore)
      .overrideProvider(PrismaService)
      .useValue(fakePrisma)
      .overrideProvider(SessionService)
      .useValue(fakeSessions)
      .overrideProvider(BACKUP_WORKER_CLIENT)
      .useValue(fakeWorker)
      .overrideProvider(BACKUP_EXPORT_CLOCK)
      .useValue(() => clockNow)
      .compile();

    app = module.createNestApplication();
    store = app.get(AuthStore);
    app.useLogger(false);
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(scratchDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    clockNow = new Date('2026-12-01T00:00:00.000Z');
    users = [
      { id: admin1, account: 'admin_one', role: 'admin', enabled: true, passwordHash: 'scrypt$secret1' },
      { id: admin2, account: 'admin_two', role: 'admin', enabled: true, passwordHash: 'scrypt$secret2' },
      { id: alice, account: 'alice_user', role: 'user', enabled: true, passwordHash: 'scrypt$secret3' },
    ];
    perms = [
      { userId: admin1, backupRead: true, backupTrigger: true, accountExport: true },
      { userId: admin2, backupRead: false, backupTrigger: false, accountExport: true },
    ];
    backupJobs = [];
    exportJobs = [];
    audits = [];
    loseExportCommitReceipt = false;
    failDownloadAudit = null;
    ledgerEntries = [
      {
        id: 'e1'.padEnd(32, '0'),
        userId: alice,
        occurredOn: new Date('2026-11-15T00:00:00.000Z'),
        direction: 'expense',
        amountMinor: 12345n,
        category: { name: '餐饮' },
        merchant: '绝密商户名称13800138000',
        note: '绝密备注alice@example.com',
      },
      {
        id: 'e2'.padEnd(32, '0'),
        userId: admin2,
        occurredOn: new Date('2026-11-15T00:00:00.000Z'),
        direction: 'income',
        amountMinor: 99999n,
        category: { name: '奖学金' },
        merchant: '他人商户',
        note: '他人备注',
      },
    ];
    workerBehavior = async () => ({ ok: false, reason: 'lock_busy' });
  });

  it('鉴权门控：未登录 401，普通用户 403，缺细粒度权限管理员 404，HEAD 返回 405', async () => {
    const server = app.getHttpServer();
    await request(server).get('/admin/backup-export/capabilities').expect(401);
    await request(server).get('/admin/backup-export/capabilities').set('Authorization', bearer(alice)).expect(403);
    await request(server).get('/admin/backups').set('Authorization', bearer(alice)).expect(403);
    await request(server).get('/admin/backups').set('Authorization', bearer(admin2)).expect(404);
    await request(server).post('/admin/backups').set('Authorization', bearer(admin2)).set('Idempotency-Key', 'k'.repeat(24)).send({ purpose: 'test' }).expect(404);
    await request(server).head(`/admin/backups/${'a'.repeat(32)}/artifact`).set('Authorization', bearer(admin1)).expect(405);
  });

  it('受控备份：锁冲突返回 503 并幂等重放失败快照；成功后下载经校验加密包且篡改即拒', async () => {
    const server = app.getHttpServer();
    const key1 = 'backup-key-'.padEnd(26, '1');

    // 1. 锁冲突返回 503，记录 failed 状态
    await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key1)
      .send({ purpose: '维护前备份' })
      .expect(503);

    // 2. 同键同载荷重试返回原 failed 快照，不再调用 worker
    let workerCalls = 0;
    workerBehavior = async () => {
      workerCalls++;
      return { ok: false, reason: 'backup_failed' };
    };
    const replay = await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key1)
      .send({ purpose: '维护前备份' })
      .expect(200);
    expect(replay.body.data.state).toBe('failed');
    expect(replay.body.data.reason).toBe('lock_busy');
    expect(workerCalls).toBe(0);

    // 3. 同键异载荷 409
    await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key1)
      .send({ purpose: '另一个用途' })
      .expect(409);

    // 4. 成功发布加密包并流式下载
    const key2 = 'backup-key-'.padEnd(26, '2');
    workerBehavior = async (jobId) => {
      const mBuf = Buffer.from(
        `format=1\nenvironment=test\nsource_uuid=11111111-1111-1111-1111-111111111111\nschema=campus\nrevision=${'8'.repeat(40)}\nauth_keyring_ref=v1\nrecovery_point_utc=20261201T000000Z\n`,
      );
      const dbBuf = Buffer.from('encrypted-mysql-dump');
      const avBuf = Buffer.from('encrypted-avatars');
      const sumsBuf = Buffer.from(
        `${sha256Hex(mBuf)}  manifest\n${sha256Hex(dbBuf)}  database.sql.gpg\n${sha256Hex(avBuf)}  avatars.tar.gpg\n`,
      );
      const artifactId = randomBytes(16).toString('hex');
      const recoveryPoint = `20261201T000000Z-${'8'.repeat(12)}`;
      const manifestDigest = sha256Hex(sumsBuf);
      const bundle = packUstarArchive([
        { name: 'manifest', content: mBuf },
        { name: 'SHA256SUMS', content: sumsBuf },
        { name: 'database.sql.gpg', content: dbBuf },
        { name: 'avatars.tar.gpg', content: avBuf },
      ]);
      const artifactDigest = sha256Hex(bundle);
      await writeAtomicFile(publishDir, `${artifactId}.tar`, bundle);
      await writeAtomicFile(
        publishDir,
        `${artifactId}.manifest.json`,
        Buffer.from(
          JSON.stringify({
            format: 1,
            kind: 'backup_bundle',
            jobId,
            artifactId,
            environment: 'test',
            recoveryPoint,
            manifestDigest,
            artifactDigest,
            artifactBytes: String(bundle.length),
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
        ),
      );
      return {
        ok: true,
        environment: 'test',
        recoveryPoint,
        artifactId,
        manifestDigest,
        artifactDigest,
        artifactBytes: BigInt(bundle.length),
      };
    };

    const okRes = await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key2)
      .send({ purpose: '正式发布留档' })
      .expect(201);
    const jobId = okRes.body.data.id as string;

    const dl = await request(server)
      .get(`/admin/backups/${jobId}/artifact`)
      .set('Authorization', bearer(admin1))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(dl.headers['cache-control']).toBe('no-store');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    const files = parseUstarArchive(dl.body as Buffer);
    expect(files.get('database.sql.gpg')?.toString('utf8')).toBe('encrypted-mysql-dump');

    // 篡改已发布压缩包，下载必须失败 (503) 并写入失败审计
    const artifactId = backupJobs.find((j) => j.id === jobId)!.artifactId as string;
    await writeFile(join(publishDir, `${artifactId}.tar`), Buffer.from('corrupted'));
    await request(server).get(`/admin/backups/${jobId}/artifact`).set('Authorization', bearer(admin1)).expect(503);
    expect(audits.some((a) => a.action === 'backup_download' && a.outcome === 'failed')).toBe(true);
  });

  it('账户导出：锁定目标、严格排除 PII 与他户数据、限制 366 天与 10000 条、隔离操作者与 24h 过期清理', async () => {
    const server = app.getHttpServer();

    // 不存在目标返回 404
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '0'))
      .send({ targetUserId: missing, purpose: '核对', startOn: '2026-11-01', endOn: '2026-11-30' })
      .expect(404);

    // 超过 366 天拒绝 422
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '1'))
      .send({ targetUserId: alice, purpose: '核对', startOn: '2025-01-01', endOn: '2026-01-03' })
      .expect(422);

    // 超过 10,000 条拒绝 422
    for (let i = 0; i < 10_005; i++) {
      ledgerEntries.push({
        id: i.toString(16).padStart(32, 'a'),
        userId: alice,
        occurredOn: new Date('2026-11-20T00:00:00.000Z'),
        direction: 'expense',
        amountMinor: 100n,
        category: { name: '交通' },
        merchant: '地铁',
        note: '',
      });
    }
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '2'))
      .send({ targetUserId: alice, purpose: '大批量测试', startOn: '2026-11-19', endOn: '2026-11-21' })
      .expect(422);

    // 仅导出 11-15 的单条记录，验证内容零 PII 且 AES-256-GCM 加密
    const expRes = await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '3'))
      .send({ targetUserId: alice, purpose: '用户申诉核对', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(201);
    const expId = expRes.body.data.id as string;
    expect(expRes.body.data.recordCount).toBe(1);

    // 另一位持有 account_export 权限的管理员不能读取或下载他人发起的导出
    await request(server).get(`/admin/account-exports/${expId}`).set('Authorization', bearer(admin2)).expect(404);
    await request(server).get(`/admin/account-exports/${expId}/download`).set('Authorization', bearer(admin2)).expect(404);

    // 原操作者下载并解密检验
    const dl = await request(server)
      .get(`/admin/account-exports/${expId}/download`)
      .set('Authorization', bearer(admin1))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const decryptedText = openAccountExport(
      dl.body as Buffer,
      decodeMasterKey(exportKey),
      `campus-ledger:account-export:v1:${expId}:${admin1}:${alice}`,
    ).toString('utf8');
    expect(decryptedText).toContain('"amount":"123.45"');
    expect(decryptedText).toContain('"categoryName":"餐饮"');
    expect(decryptedText).not.toContain('13800138000');
    expect(decryptedText).not.toContain('alice@example.com');
    expect(decryptedText).not.toContain('他人商户');
    expect(decryptedText).not.toContain('scrypt$');

    // 撤销权限后立即拒绝查询和下载
    perms[0]!.accountExport = false;
    await request(server).get(`/admin/account-exports/${expId}`).set('Authorization', bearer(admin1)).expect(404);
    await request(server).get(`/admin/account-exports/${expId}/download`).set('Authorization', bearer(admin1)).expect(404);
    perms[0]!.accountExport = true;

    // 推进 24 小时后过期，下载返回 404 且文件被清除并写清理审计
    clockNow = new Date('2026-12-02T00:00:01.000Z');
    await request(server).get(`/admin/account-exports/${expId}/download`).set('Authorization', bearer(admin1)).expect(404);
    expect(existsSync(join(exportDir, `${expId}.enc`))).toBe(false);

    // 新建一个导出，通过定时清理器清理过期产物
    const exp2 = await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '4'))
      .send({ targetUserId: alice, purpose: '再次核对', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(201);
    const exp2Id = exp2.body.data.id as string;
    expect(existsSync(join(exportDir, `${exp2Id}.enc`))).toBe(true);
    clockNow = new Date('2026-12-03T01:00:00.000Z');
    const service = app.get(BackupExportService);
    expect(await service.cleanupExpiredExports()).toBe(1);
    expect(existsSync(join(exportDir, `${exp2Id}.enc`))).toBe(false);
    expect(audits.some((a) => a.action === 'export_expire_cleanup' && a.jobId === exp2Id)).toBe(true);
    // 审计绝不落盘账单敏感信息
    const auditSerialized = JSON.stringify(audits);
    expect(auditSerialized).not.toContain('13800138000');
    expect(auditSerialized).not.toContain('alice@example.com');
  });

  const createLifecycleExport = (key: string) => request(app.getHttpServer())
    .post('/admin/account-exports')
    .set('Authorization', bearer(admin1))
    .set('Idempotency-Key', key)
    .send({ targetUserId: alice, purpose: '恢复验证', startOn: '2026-11-01', endOn: '2026-11-30' });

  it('导出已提交但回执丢失时，同键重试仍可下载原产物', async () => {
    const key = 'recover-commit-receipt-001';
    loseExportCommitReceipt = true;
    await createLifecycleExport(key).expect(503);
    const replay = await createLifecycleExport(key).expect(200);
    const { id, state } = replay.body.data;
    expect(state).toBe('succeeded');
    expect(exportJobs).toHaveLength(1);
    await request(app.getHttpServer()).get(`/admin/account-exports/${id}/download`)
      .set('Authorization', bearer(admin1)).expect(200);
  });

  it('测试部署启动周期清理，过期导出无需下载请求即可删除', async () => {
    const created = await createLifecycleExport('recover-test-cleanup-0001').expect(201);
    const { id } = created.body.data;
    const service = app.get(BackupExportService);
    service.onModuleDestroy();
    jest.useFakeTimers();
    const maintenance = jest.spyOn(service as unknown as { runMaintenance(): Promise<void> }, 'runMaintenance');
    try {
      // Start one maintenance cycle before expiry, then let the scheduled cycle run after expiry.
      service.onModuleInit();
      await maintenance.mock.results[0]?.value;
      clockNow = new Date('2026-12-02T00:01:00Z');
      await jest.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(maintenance).toHaveBeenCalledTimes(2);
      await maintenance.mock.results[1]?.value;
      expect(existsSync(join(exportDir, `${id}.enc`))).toBe(false);
      expect(existsSync(join(exportDir, `${id}.manifest.json`))).toBe(false);
      expect(audits.some((entry) => entry.jobId === id && entry.action === 'export_expire_cleanup')).toBe(true);
    } finally {
      maintenance.mockRestore();
      service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('下载完成审计写入中断后，由新实例从本地回执补写一次', async () => {
    const created = await createLifecycleExport('recover-download-audit-01').expect(201);
    const { id } = created.body.data;
    failDownloadAudit = 'succeeded';
    const actor = { userId: admin1, sessionId: `sess-${admin1}` };
    await app.get(BackupExportService).downloadAccountExport(actor, id, async ({ stream }) => {
      let bytes = 0;
      for await (const chunk of stream) bytes += Buffer.byteLength(chunk);
      expect(bytes).toBeGreaterThan(0);
      return true;
    });
    const outcomes = () => audits.filter((a) => a.action === 'export_download').map((a) => a.outcome);
    expect(outcomes()).toEqual(['started']);
    const journal = new DownloadAuditJournal(join(exportDir, 'download-audit'), store, () => clockNow);
    await journal.reconcile();
    await journal.reconcile();
    expect(outcomes()).toEqual(['started', 'succeeded']);
  });

  it('备份归档、清单与回执全部清除后才追加一条过期清理审计', async () => {
    const id = 'c'.repeat(32);
    const artifactId = 'd'.repeat(32);
    const digest = 'e'.repeat(64);
    backupJobs.push({
      id, actorId: admin1, state: 'succeeded', artifactId, artifactDigest: digest, purpose: '到期核对',
      createdAt: new Date('2026-11-28T00:00:00Z'), expiresAt: new Date('2026-11-30T00:00:00Z'),
    });
    await mkdir(publishDir, { recursive: true });
    const remaining = join(publishDir, `job-${id}.result.json`);
    await writeFile(remaining, '{}');
    const service = app.get(BackupExportService);
    await service.reconcileExpiredBackups();
    expect(audits).toEqual([]);
    await unlink(remaining);
    await service.reconcileExpiredBackups();
    await service.reconcileExpiredBackups();
    expect(backupJobs[0]?.state).toBe('expired');
    expect(audits).toEqual([expect.objectContaining({
      jobId: id, action: 'backup_expire_cleanup', outcome: 'succeeded', artifactDigest: digest,
    })]);
  });

  it('并发校验：同一操作者已有运行中的导出任务时拒绝第二个导出 (409 REQUEST_IN_PROGRESS)', async () => {
    const server = app.getHttpServer();
    exportJobs.push({
      id: 'f'.repeat(32),
      actorId: admin1,
      targetUserId: alice,
      keyHash: createHash('sha256').update('inflight-key').digest('hex'),
      requestDigest: '0'.repeat(64),
      purpose: '进行中',
      startOn: new Date('2026-11-01T00:00:00Z'),
      endOn: new Date('2026-11-02T00:00:00Z'),
      state: 'running',
      recordCount: null,
      artifactDigest: null,
      artifactBytes: null,
      reason: null,
      createdAt: new Date(),
      finishedAt: null,
      expiresAt: null,
      cleanedAt: null,
    });
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'exp-key-'.padEnd(26, '5'))
      .send({ targetUserId: alice, purpose: '并发第二个', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(409);
  });

  it('ustar 解析拒绝篡改校验和与重复成员', () => {
    const valid = packUstarArchive([
      { name: 'manifest', content: Buffer.from('format=1\n') },
      { name: 'SHA256SUMS', content: Buffer.from('abc\n') },
    ]);
    const badSum = Buffer.from(valid);
    badSum[0] = 'X'.charCodeAt(0);
    expect(() => parseUstarArchive(badSum)).toThrow(ArtifactIntegrityError);

    const dup = packUstarArchive([
      { name: 'manifest', content: Buffer.from('a') },
      { name: 'manifest', content: Buffer.from('b') },
    ]);
    expect(() => parseUstarArchive(dup)).toThrow(ArtifactIntegrityError);
  });

  const fixtureRecoveryPoint = '20261201T020000Z-777777777777';

  async function publishBackupFixture(asyncJobId: string, withReceipt = true): Promise<string> {
    // worker 异步写出产物与 job-<id>.result.json
    const mBuf = Buffer.from(
      `format=1\nenvironment=test\nsource_uuid=11111111-1111-1111-1111-111111111111\nschema=campus\nrevision=${'7'.repeat(40)}\nauth_keyring_ref=v1\nrecovery_point_utc=20261201T020000Z\n`,
    );
    const dbBuf = Buffer.from('async-sql-dump');
    const avBuf = Buffer.from('async-avatars');
    const sumsBuf = Buffer.from(
      `${sha256Hex(mBuf)}  manifest\n${sha256Hex(dbBuf)}  database.sql.gpg\n${sha256Hex(avBuf)}  avatars.tar.gpg\n`,
    );
    const artifactId = randomBytes(16).toString('hex');
    const recoveryPoint = fixtureRecoveryPoint;
    const manifestDigest = sha256Hex(sumsBuf);
    const bundle = packUstarArchive([
      { name: 'manifest', content: mBuf },
      { name: 'SHA256SUMS', content: sumsBuf },
      { name: 'database.sql.gpg', content: dbBuf },
      { name: 'avatars.tar.gpg', content: avBuf },
    ]);
    const artifactDigest = sha256Hex(bundle);
    await writeAtomicFile(publishDir, `${artifactId}.tar`, bundle);
    await writeAtomicFile(
      publishDir,
      `${artifactId}.manifest.json`,
      Buffer.from(
        JSON.stringify({
          format: 1,
          kind: 'backup_bundle',
          jobId: asyncJobId,
          artifactId,
          environment: 'test',
          recoveryPoint,
          manifestDigest,
          artifactDigest,
          artifactBytes: String(bundle.length),
          createdAt: '2026-12-01T02:00:00.000Z',
        }),
      ),
    );
    if (!withReceipt) return artifactId;
    await writeAtomicFile(
      publishDir,
      `job-${asyncJobId}.result.json`,
      Buffer.from(
        JSON.stringify({
          jobId: asyncJobId,
          ok: true,
          environment: 'test',
          recoveryPoint,
          artifactId,
          manifestDigest,
          artifactDigest,
          artifactBytes: String(bundle.length),
        }),
      ),
    );
    return artifactId;
  }

  async function createAsyncBackup(key: string): Promise<string> {
    workerBehavior = async () => ({ ok: true, accepted: true });
    const { body } = await request(app.getHttpServer()).post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key)
      .send({ purpose: '异步备份恢复验证' })
      .expect(202);
    return body.data.id as string;
  }

  it('备份校验后数据库事务暂时失败，同键核对成功且只记一条成功审计', async () => {
    const key = 'recover-backup-db-commit-01';
    const id = await createAsyncBackup(key);
    await publishBackupFixture(id);
    const service = app.get(BackupExportService);
    const transaction = jest.spyOn(store, 'transaction');
    try {
      transaction.mockRejectedValueOnce(new Error('database disconnected before commit'));
      await expect(service.reconcileRunningBackupJobs()).rejects.toThrow('database disconnected before commit');
    } finally {
      transaction.mockRestore();
    }
    expect(backupJobs.find((job) => job.id === id)?.state).toBe('running');
    const replay = await request(app.getHttpServer()).post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', key)
      .send({ purpose: '异步备份恢复验证' })
      .expect(200);
    expect(replay.body.data).toMatchObject({ id, state: 'succeeded' });
    expect(audits.filter((entry) => entry.jobId === id && entry.action === 'backup_trigger')
      .map((entry) => entry.outcome)).toEqual(['started', 'succeeded']);
  });

  it('备份结果回执丢失时，只恢复通过完整性校验且与任务绑定的归档', async () => {
    const complete = await createAsyncBackup('recover-backup-receipt-001');
    const broken = await createAsyncBackup('recover-backup-receipt-002');
    await publishBackupFixture(complete, false);
    const brokenArtifact = await publishBackupFixture(broken, false);
    await writeFile(join(publishDir, `${brokenArtifact}.tar`), 'corrupt archive');
    clockNow = new Date(clockNow.getTime() + 16 * 60 * 1000);

    const details = (id: string) => request(app.getHttpServer())
      .get(`/admin/backups/${id}`).set('Authorization', bearer(admin1)).expect(200);
    expect((await details(complete)).body.data.state).toBe('succeeded');
    expect((await details(broken)).body.data.state).toBe('failed');
  });

  it.each(['backup', 'export'] as const)('下载缺少产物且失败审计断开，补写时保留单条失败结果 (%s)', async (kind) => {
    let id: string;
    let path: string;
    if (kind === 'backup') {
      id = await createAsyncBackup('recover-backup-audit-failure');
      const artifactId = await publishBackupFixture(id);
      await app.get(BackupExportService).reconcileRunningBackupJobs();
      await unlink(join(publishDir, `${artifactId}.tar`));
      path = `/admin/backups/${id}/artifact`;
    } else {
      const { body } = await createLifecycleExport('recover-export-audit-failure').expect(201);
      id = body.data.id as string;
      await unlink(join(exportDir, `${id}.enc`));
      path = `/admin/account-exports/${id}/download`;
    }

    const outcomes = () => audits.filter((entry) => entry.jobId === id && entry.action === `${kind}_download`);
    failDownloadAudit = 'failed';
    await request(app.getHttpServer()).get(path).set('Authorization', bearer(admin1)).expect(503);
    expect(outcomes()).toEqual([expect.objectContaining({ outcome: 'started' })]);
    const journal = new DownloadAuditJournal(join(exportDir, 'download-audit'), store, () => clockNow);
    await journal.reconcile();
    await journal.reconcile();
    expect(outcomes()).toEqual([
      expect.objectContaining({ outcome: 'started' }),
      expect.objectContaining({ outcome: 'failed', reason: 'artifact_missing_or_unsafe' }),
    ]);
  });

  it('账户导出在最终授权期间到期时拒绝传输并保留失败审计', async () => {
    const { body } = await createLifecycleExport('recover-export-final-expiry').expect(201);
    const { id, expiresAt } = body.data as { id: string; expiresAt: string };
    const expiration = Date.parse(expiresAt);
    clockNow = new Date(expiration - 1);
    const sessions = app.get(SessionService);
    const original = sessions.authorizeRead.bind(sessions);
    let checks = 0;
    const authorize = jest.spyOn(sessions, 'authorizeRead').mockImplementation(async (...args) => {
      await original(...args);
      if (++checks === 3) clockNow = new Date(expiration);
    });
    try {
      await request(app.getHttpServer()).get(`/admin/account-exports/${id}/download`)
        .set('Authorization', bearer(admin1)).expect(404);
    } finally {
      authorize.mockRestore();
    }
    expect(audits).toContainEqual(expect.objectContaining({ jobId: id, action: 'export_download', outcome: 'failed', reason: 'expired' }));
  });

  it('异步 202 备份经 result.json 核对完成，超时 running 自动收口且仅 trigger 权限审计隔离', async () => {
    const server = app.getHttpServer();
    const keyAsync = 'async-key-'.padEnd(26, '1');
    workerBehavior = async () => ({ ok: true, accepted: true });

    const triggerRes = await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', keyAsync)
      .send({ purpose: '异步停写备份' })
      .expect(202);
    const asyncJobId = triggerRes.body.data.id as string;
    expect(triggerRes.body.data.state).toBe('running');

    await publishBackupFixture(asyncJobId);

    const detail = await request(server).get(`/admin/backups/${asyncJobId}`).set('Authorization', bearer(admin1)).expect(200);
    expect(detail.body.data.state).toBe('succeeded');
    expect(detail.body.data.recoveryPoint).toBe(fixtureRecoveryPoint);

    // 另一位仅拥有 backup_trigger（无 backup_read）的管理员只能看到自己的备份审计
    perms.find((p) => p.userId === admin2)!.backupTrigger = true;
    await request(server)
      .post('/admin/backups')
      .set('Authorization', bearer(admin2))
      .set('Idempotency-Key', 'trigger-only-'.padEnd(26, '2'))
      .send({ purpose: 'admin2 自发起' })
      .expect(202);
    const auditAdmin2 = await request(server).get('/admin/backup-export/audit').set('Authorization', bearer(admin2)).expect(200);
    const scopes2 = (auditAdmin2.body.data.items as Array<{ actorId: string | null; scope: string }>).filter((a) => a.scope === 'backup');
    expect(scopes2.length).toBeGreaterThan(0);
    expect(scopes2.every((a) => a.actorId === admin2)).toBe(true);

    // 超过 BACKUP_RUNNING_LEASE_MS 无 result.json 的 running 任务自动收口为 worker_timeout
    clockNow = new Date(clockNow.getTime() + 16 * 60 * 1000);
    const listAfterTimeout = await request(server).get('/admin/backups').set('Authorization', bearer(admin1)).expect(200);
    const timedOutJob = (listAfterTimeout.body.data.items as Array<{ id: string; state: string; reason: string }>).find(
      (j) => j.id !== asyncJobId,
    );
    expect(timedOutJob?.state).toBe('failed');
    expect(timedOutJob?.reason).toBe('worker_timeout');
  });

  it('账户导出支持同键重放与异载荷 409、游标分页及过期清理超时与失败审计', async () => {
    const server = app.getHttpServer();
    const expKey = 'exp-replay-'.padEnd(26, '9');
    const created = await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', expKey)
      .send({ targetUserId: alice, purpose: '重放验证', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(201);

    const replayed = await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', expKey)
      .send({ targetUserId: alice, purpose: '重放验证', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(200);
    expect(replayed.body.data.id).toBe(created.body.data.id);

    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', expKey)
      .send({ targetUserId: alice, purpose: '篡改用途', startOn: '2026-11-14', endOn: '2026-11-16' })
      .expect(409);

    // 超时卡死 running 导出自动收口，以及无法清理非常规文件（同名目录）时保留 cleanedAt: null 并写 failed cleanup_failed
    const staleId = '9'.repeat(32);
    exportJobs.push({
      id: staleId,
      actorId: admin1,
      targetUserId: alice,
      keyHash: createHash('sha256').update('stale-export').digest('hex'),
      requestDigest: '1'.repeat(64),
      purpose: '卡死导出',
      startOn: new Date('2026-11-14T00:00:00Z'),
      endOn: new Date('2026-11-15T00:00:00Z'),
      state: 'running',
      recordCount: null,
      artifactDigest: null,
      artifactBytes: null,
      reason: null,
      createdAt: new Date(clockNow.getTime() - 6 * 60 * 1000),
      finishedAt: null,
      expiresAt: null,
      cleanedAt: null,
    });
    const failedCleanId = '8'.repeat(32);
    exportJobs.push({
      id: failedCleanId,
      actorId: admin1,
      targetUserId: alice,
      keyHash: createHash('sha256').update('failed-clean').digest('hex'),
      requestDigest: '2'.repeat(64),
      purpose: '清理失败演练',
      startOn: new Date('2026-11-14T00:00:00Z'),
      endOn: new Date('2026-11-15T00:00:00Z'),
      state: 'succeeded',
      recordCount: 1,
      artifactDigest: '3'.repeat(64),
      artifactBytes: 64n,
      reason: null,
      createdAt: new Date(clockNow.getTime() - 25 * 60 * 60 * 1000),
      finishedAt: new Date(clockNow.getTime() - 25 * 60 * 60 * 1000),
      expiresAt: new Date(clockNow.getTime() - 60 * 60 * 1000),
      cleanedAt: null,
    });
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(exportDir, `${failedCleanId}.enc`), { recursive: true });

    const service = app.get(BackupExportService);
    await service.cleanupExpiredExports();
    expect(exportJobs.find((j) => j.id === staleId)?.state).toBe('failed');
    expect(exportJobs.find((j) => j.id === staleId)?.reason).toBe('worker_timeout');
    expect(exportJobs.find((j) => j.id === failedCleanId)?.state).toBe('expired');
    expect(exportJobs.find((j) => j.id === failedCleanId)?.cleanedAt).toBeNull();
    expect(
      audits.some(
        (a) =>
          a.jobId === failedCleanId &&
          a.action === 'export_expire_cleanup' &&
          a.outcome === 'failed' &&
          a.reason === 'cleanup_failed',
      ),
    ).toBe(true);

    // 验证 Spec 15 §6.2 精确边界：366 天放行 vs 367 天拒绝；10,000 条放行 vs 10,001 条拒绝
    const targetBound = '7'.repeat(32);
    users.push({ id: targetBound, account: 'bound_user', role: 'user', enabled: true, passwordHash: 'scrypt$h' });
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'days-366-'.padEnd(26, '1'))
      .send({ targetUserId: targetBound, purpose: '恰好 366 天', startOn: '2025-01-01', endOn: '2026-01-01' })
      .expect(201);
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'days-367-'.padEnd(26, '1'))
      .send({ targetUserId: targetBound, purpose: '超过 367 天', startOn: '2025-01-01', endOn: '2026-01-02' })
      .expect(422);

    for (let i = 0; i < 10_000; i++) {
      ledgerEntries.push({
        id: i.toString(16).padStart(32, 'b'),
        userId: targetBound,
        occurredOn: new Date('2026-11-10T00:00:00.000Z'),
        direction: 'expense',
        amountMinor: 50n,
        category: { name: '日用' },
        merchant: '商店',
        note: '',
      });
    }
    const maxAllowed = await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'rec-10000-'.padEnd(26, '1'))
      .send({ targetUserId: targetBound, purpose: '恰好一万条', startOn: '2026-11-09', endOn: '2026-11-11' })
      .expect(201);
    expect(maxAllowed.body.data.recordCount).toBe(10_000);

    ledgerEntries.push({
      id: 'c'.repeat(32),
      userId: targetBound,
      occurredOn: new Date('2026-11-10T00:00:00.000Z'),
      direction: 'expense',
      amountMinor: 50n,
      category: { name: '日用' },
      merchant: '商店',
      note: '',
    });
    await request(server)
      .post('/admin/account-exports')
      .set('Authorization', bearer(admin1))
      .set('Idempotency-Key', 'rec-10001-'.padEnd(26, '1'))
      .send({ targetUserId: targetBound, purpose: '超出一万零一条', startOn: '2026-11-09', endOn: '2026-11-11' })
      .expect(422);

    // 验证列表游标查询接口（before 参数校验）
    const p1 = await request(server).get('/admin/account-exports').set('Authorization', bearer(admin1)).expect(200);
    const firstId = (p1.body.data.items as Array<{ id: string }>)[0]!.id;
    const p2 = await request(server).get(`/admin/account-exports?before=${firstId}`).set('Authorization', bearer(admin1)).expect(200);
    expect((p2.body.data.items as Array<{ id: string }>).some((x) => x.id === firstId)).toBe(false);
    await request(server).get(`/admin/backup-export/audit?before=${'0'.repeat(32)}`).set('Authorization', bearer(admin1)).expect(404);
  });

  it('未配置 BACKUP_WORKER_URL 或 BACKUP_EXPORT_DIR 时相关 HTTP 端点返回 503 降级', async () => {
    const savedUrl = process.env.BACKUP_WORKER_URL;
    const savedToken = process.env.BACKUP_WORKER_TOKEN;
    const savedPub = process.env.BACKUP_PUBLISH_DIR;
    const savedExp = process.env.BACKUP_EXPORT_DIR;
    const savedExpKey = process.env.BACKUP_EXPORT_ENCRYPTION_KEY;
    delete process.env.BACKUP_WORKER_URL;
    delete process.env.BACKUP_WORKER_TOKEN;
    delete process.env.BACKUP_PUBLISH_DIR;
    delete process.env.BACKUP_EXPORT_DIR;
    delete process.env.BACKUP_EXPORT_ENCRYPTION_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthStore)
      .useValue({ transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()) })
      .overrideProvider(PrismaService)
      .useValue({
        $transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
        backupJob: { findMany: async () => [] },
        accountExportJob: { findMany: async () => [] },
        onModuleDestroy: async () => undefined,
      })
      .overrideProvider(SessionService)
      .useValue({
        authenticate: async (token: string) =>
          token === tokens.get(admin1) ? { userId: admin1, sessionId: `sess-${admin1}` } : (() => { throw new Error('bad'); })(),
        authorizeRead: async () => undefined,
        authorizeWrite: async () => undefined,
      })
      .compile();
    const disabledApp = moduleRef.createNestApplication();
    disabledApp.useLogger(false);
    configureApp(disabledApp);
    await disabledApp.init();
    try {
      const srv = disabledApp.getHttpServer();
      const caps = await request(srv).get('/admin/backup-export/capabilities').set('Authorization', bearer(admin1)).expect(200);
      expect(caps.body.data.backupWorkerAvailable).toBe(false);
      expect(caps.body.data.accountExportAvailable).toBe(false);
      await request(srv)
        .post('/admin/backups')
        .set('Authorization', bearer(admin1))
        .set('Idempotency-Key', 'no-worker-'.padEnd(26, '1'))
        .send({ purpose: '未配置降级' })
        .expect(503);
      await request(srv)
        .post('/admin/account-exports')
        .set('Authorization', bearer(admin1))
        .set('Idempotency-Key', 'no-export-'.padEnd(26, '1'))
        .send({ targetUserId: alice, purpose: '未配置降级', startOn: '2026-11-14', endOn: '2026-11-16' })
        .expect(503);
    } finally {
      await disabledApp.close();
      process.env.BACKUP_WORKER_URL = savedUrl;
      process.env.BACKUP_WORKER_TOKEN = savedToken;
      process.env.BACKUP_PUBLISH_DIR = savedPub;
      process.env.BACKUP_EXPORT_DIR = savedExp;
      process.env.BACKUP_EXPORT_ENCRYPTION_KEY = savedExpKey;
    }
  });
});
