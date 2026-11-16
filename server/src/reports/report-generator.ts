import { Injectable } from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import { REPORT_LIMITS, reportRowCount, type ReportFormat, type ReportModel } from './report-model.js';

export type ReportGenerationCode =
  | 'REPORT_LIMIT_EXCEEDED'
  | 'REPORT_GENERATION_FAILED'
  | 'REPORT_GENERATION_TIMEOUT'
  | 'REPORT_CANCELLED';

export class ReportGenerationError extends Error {
  constructor(readonly code: ReportGenerationCode) {
    super(code);
    this.name = 'ReportGenerationError';
  }
}

/**
 * One worker entry per file format. Both entries take the same `ReportModel` and
 * return bytes; nothing format-specific leaks into the caller.
 */
const WORKERS: Readonly<Record<ReportFormat, URL>> = Object.freeze({
  xlsx: new URL('./xlsx-worker.mjs', import.meta.url),
  pdf: new URL('./pdf-worker.mjs', import.meta.url),
});

/**
 * Runs the file writer in a terminable worker so a large report cannot block the
 * main event loop. Capacity is bounded by ReportSlots; this class owns the
 * 15-second generation budget, cancellation and result checks.
 */
@Injectable()
export class ReportGenerator {
  protected readonly timeoutMs: number = REPORT_LIMITS.generationMs;

  protected startWorker(report: ReportModel, format: ReportFormat): Worker {
    return new Worker(WORKERS[format], {
      workerData: { report },
      execArgv: [],
      env: {},
      resourceLimits: {
        maxOldGenerationSizeMb: REPORT_LIMITS.workerHeapMb,
        maxYoungGenerationSizeMb: 16,
        stackSizeMb: 4,
      },
    });
  }

  async generate(
    report: ReportModel,
    format: ReportFormat,
    { signal, deadline }: { signal?: AbortSignal; deadline?: number } = {},
  ): Promise<Buffer> {
    if (report.categories.length > REPORT_LIMITS.categoryRows || reportRowCount(report) > REPORT_LIMITS.reportRows) {
      throw new ReportGenerationError('REPORT_LIMIT_EXCEEDED');
    }
    if (signal?.aborted) throw new ReportGenerationError('REPORT_CANCELLED');

    const remaining = deadline === undefined ? this.timeoutMs : Math.min(this.timeoutMs, deadline - Date.now());
    if (remaining <= 0) throw new ReportGenerationError('REPORT_GENERATION_TIMEOUT');

    return await new Promise<Buffer>((resolve, reject) => {
      let worker: Worker;
      try {
        worker = this.startWorker(report, format);
      } catch {
        reject(new ReportGenerationError('REPORT_GENERATION_FAILED'));
        return;
      }

      let bytes: Buffer | undefined;
      let failure: ReportGenerationCode | undefined;
      const stop = (code: ReportGenerationCode): void => {
        failure ??= code;
        void worker.terminate().catch(() => { /* exit handler settles the operation */ });
      };
      const timer = setTimeout(() => stop('REPORT_GENERATION_TIMEOUT'), Math.max(1, remaining));
      const cancel = (): void => stop('REPORT_CANCELLED');
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();

      worker.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object' || failure || bytes) {
          stop('REPORT_GENERATION_FAILED');
          return;
        }
        if ('failure' in message) {
          failure = message.failure === 'REPORT_LIMIT_EXCEEDED'
            ? 'REPORT_LIMIT_EXCEEDED'
            : 'REPORT_GENERATION_FAILED';
          return;
        }
        if ('result' in message && message.result instanceof Uint8Array &&
          message.result.length > 0 && message.result.length <= REPORT_LIMITS.fileBytes) {
          bytes = Buffer.from(message.result);
          return;
        }
        stop('REPORT_GENERATION_FAILED');
      });
      worker.once('error', () => { failure ??= 'REPORT_GENERATION_FAILED'; });
      worker.once('exit', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (failure) reject(new ReportGenerationError(failure));
        else if (code !== 0 || !bytes) reject(new ReportGenerationError('REPORT_GENERATION_FAILED'));
        else resolve(bytes);
      });
    });
  }
}
