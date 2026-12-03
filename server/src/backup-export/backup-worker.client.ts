import { Inject, Injectable } from '@nestjs/common';
import http from 'node:http';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import type { BackupWorkerClient, BackupWorkerResult } from './backup-export.types.js';

interface WorkerResponseBody {
  ok?: boolean;
  accepted?: unknown;
  environment?: unknown;
  recoveryPoint?: unknown;
  artifactId?: unknown;
  manifestDigest?: unknown;
  artifactDigest?: unknown;
  artifactBytes?: unknown;
  expiresAt?: unknown;
  reason?: unknown;
}

const FAILURE_REASONS = new Set([
  'lock_busy',
  'worker_timeout',
  'worker_unavailable',
  'manifest_invalid',
  'backup_failed',
]);

@Injectable()
export class HttpBackupWorkerClient implements BackupWorkerClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async triggerBackup(jobId: string): Promise<BackupWorkerResult> {
    const settings = this.config.backupExport;
    if (!settings?.workerUrl || !settings.publishDir) {
      return { ok: false, reason: 'worker_unavailable' };
    }
    const payload = JSON.stringify({ jobId });
    try {
      const response = await this.post(settings.workerUrl, payload, settings.workerToken, settings.workerTimeoutMs);
      if (response.statusCode === 503) {
        return { ok: false, reason: 'lock_busy' };
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const parsed = parseWorkerJson(response.body);
        const reason = typeof parsed?.reason === 'string' && FAILURE_REASONS.has(parsed.reason)
          ? (parsed.reason as Extract<BackupWorkerResult, { ok: false }>['reason'])
          : 'backup_failed';
        return { ok: false, reason };
      }
      const data = parseWorkerJson(response.body);
      if (response.statusCode === 202 && data?.ok === true && data.accepted === true) {
        return { ok: true, accepted: true };
      }
      const rawBytes = data?.artifactBytes;
      const parsedBytes =
        typeof rawBytes === 'number' && Number.isSafeInteger(rawBytes) && rawBytes >= 0
          ? BigInt(rawBytes)
          : typeof rawBytes === 'string' && /^(?:0|[1-9]\d*)$/.test(rawBytes)
            ? BigInt(rawBytes)
            : null;
      if (
        !data ||
        data.ok !== true ||
        typeof data.environment !== 'string' ||
        typeof data.recoveryPoint !== 'string' ||
        typeof data.artifactId !== 'string' ||
        typeof data.manifestDigest !== 'string' ||
        typeof data.artifactDigest !== 'string' ||
        parsedBytes === null ||
        !/^[a-f0-9]{32}$/.test(data.artifactId) ||
        !/^[a-f0-9]{64}$/.test(data.manifestDigest) ||
        !/^[a-f0-9]{64}$/.test(data.artifactDigest) ||
        (data.expiresAt !== undefined && (typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt))))
      ) {
        return { ok: false, reason: 'manifest_invalid' };
      }
      return {
        ok: true,
        environment: data.environment,
        recoveryPoint: data.recoveryPoint,
        artifactId: data.artifactId,
        manifestDigest: data.manifestDigest,
        artifactDigest: data.artifactDigest,
        artifactBytes: parsedBytes,
        ...(typeof data.expiresAt === 'string' ? { expiresAt: data.expiresAt } : {}),
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKER_TIMEOUT') {
        return { ok: false, reason: 'worker_timeout', outcomeUnknown: true };
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ECONNREFUSED' || code === 'ENOENT') {
        return { ok: false, reason: 'worker_unavailable' };
      }
      return { ok: false, reason: 'worker_unavailable', outcomeUnknown: true };
    }
  }

  private post(
    workerUrl: string,
    body: string,
    token: string | undefined,
    timeoutMs: number,
  ): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      let options: http.RequestOptions;
      if (workerUrl.startsWith('unix:')) {
        options = { socketPath: workerUrl.slice(5), path: '/jobs', method: 'POST', headers };
      } else {
        const parsed = new URL(workerUrl);
        options = {
          hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
          port: parsed.port === '' ? 80 : Number(parsed.port),
          path: parsed.pathname === '/' ? '/jobs' : parsed.pathname,
          method: 'POST',
          headers,
        };
      }

      const finish = (error: Error): void => {
        clearTimeout(deadline);
        reject(error);
      };
      const req = http.request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.once('aborted', () => finish(new Error('WORKER_RESPONSE_ABORTED')));
        res.once('error', finish);
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 65536) {
            req.destroy(new Error('WORKER_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          resolve({ statusCode: res.statusCode ?? 500, body: Buffer.concat(chunks).toString('utf8') });
        });
      });
      const deadline = setTimeout(() => {
        finish(new Error('WORKER_TIMEOUT'));
        req.destroy();
      }, timeoutMs);
      req.once('error', finish);
      req.end(body);
    });
  }
}

function parseWorkerJson(raw: string): WorkerResponseBody | null {
  try {
    return JSON.parse(raw) as WorkerResponseBody;
  } catch {
    return null;
  }
}
