import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import type { AuthStore } from '../auth/auth-store.js';
import { readRegularFileStrict, removeRegularFileIfPresent, writeAtomicFile } from './backup-export-storage.js';

export interface DownloadAudit {
  actorId: string;
  operator: string;
  targetUserId?: string | null;
  jobId: string;
  scope: 'backup' | 'account_export';
  action: 'backup_download' | 'export_download';
  purpose: string;
  artifactDigest: string | null;
}

interface AuditReceipt extends DownloadAudit {
  outcome: 'succeeded' | 'failed';
  reason: 'transfer_aborted' | 'outcome_unknown' | null;
  createdAt: string;
}

const INTERRUPTED_DOWNLOAD_GRACE_MS = 15 * 60 * 1000;
const RECEIPT_FILE = /^([a-f0-9]{32})\.json$/;

export class DownloadAuditJournal {
  private readonly logger = new Logger(DownloadAuditJournal.name);
  private readonly active = new Set<string>();

  constructor(
    private readonly directory: string | undefined,
    private readonly store: AuthStore,
    private readonly clock: () => Date,
  ) {}

  async begin(entry: DownloadAudit): Promise<string> {
    const id = randomBytes(16).toString('hex');
    this.active.add(id);
    try {
      // Reserve a recoverable outcome before any response bytes are sent.
      await this.write(id, { ...entry, outcome: 'failed', reason: 'outcome_unknown', createdAt: this.clock().toISOString() });
      return id;
    } catch (error) {
      this.active.delete(id);
      throw error;
    }
  }

  async finish(id: string, entry: DownloadAudit, delivered: boolean): Promise<void> {
    const receipt: AuditReceipt = {
      ...entry,
      outcome: delivered ? 'succeeded' : 'failed',
      reason: delivered ? null : 'transfer_aborted',
      createdAt: this.clock().toISOString(),
    };
    try {
      await this.write(id, receipt).catch(() => this.logger.warn('DOWNLOAD_AUDIT_JOURNAL_WRITE_FAILED'));
      await this.persist(id, receipt);
    } catch {
      this.logger.warn('DOWNLOAD_AUDIT_PENDING');
    } finally {
      this.active.delete(id);
    }
  }

  async reconcile(): Promise<void> {
    if (!this.directory) return;
    const directory = await lstat(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!directory) return;
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('invalid_download_audit_directory');
    const now = this.clock().getTime();
    for (const name of await readdir(this.directory)) {
      const id = RECEIPT_FILE.exec(name)?.[1];
      if (!id || this.active.has(id)) continue;
      try {
        const raw = await readRegularFileStrict(this.directory, name);
        const receipt = JSON.parse(raw.toString('utf8')) as AuditReceipt;
        if (receipt.reason === 'outcome_unknown' && now - Date.parse(receipt.createdAt) < INTERRUPTED_DOWNLOAD_GRACE_MS) {
          continue;
        }
        await this.persist(id, receipt);
      } catch {
        this.logger.warn('DOWNLOAD_AUDIT_RECONCILIATION_PENDING');
      }
    }
  }

  private async write(id: string, receipt: AuditReceipt): Promise<void> {
    if (!this.directory) throw new Error('download_audit_directory_unconfigured');
    await writeAtomicFile(this.directory, `${id}.json`, Buffer.from(JSON.stringify(receipt)));
  }

  private async persist(id: string, receipt: AuditReceipt): Promise<void> {
    await this.store.transaction(async (tx) => {
      // Replaying after a lost commit acknowledgement keeps one append-only record.
      if (await tx.backupExportAudit.findUnique({ where: { id }, select: { id: true } })) return;
      await tx.backupExportAudit.create({
        data: { ...receipt, id, createdAt: new Date(receipt.createdAt) },
      });
    });
    if (this.directory) await removeRegularFileIfPresent(this.directory, `${id}.json`);
  }
}
