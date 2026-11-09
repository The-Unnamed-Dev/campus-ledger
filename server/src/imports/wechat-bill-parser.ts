import { Worker } from 'node:worker_threads';
import { MAX_ENTRY_AMOUNT_MINOR } from '../ledger/money.js';
import { IMPORT_FAILURE_CODES, ImportParseError, type ImportFailureCode, type WechatParseResult } from './import-types.js';

export const WECHAT_IMPORT_LIMITS = Object.freeze({ fileBytes: 10 * 1024 * 1024, rows: 10000,
  timeoutMs: 30000, concurrent: 2, expandedBytes: 64 * 1024 * 1024, workerHeapMb: 128 });

/** Internal service for #64. The upload and confirmation APIs are separate work. */
export class WechatBillParser {
  private active = 0;
  protected readonly timeoutMs: number = WECHAT_IMPORT_LIMITS.timeoutMs;

  protected startWorker(bytes: Uint8Array): Worker {
    return new Worker(new URL('./wechat-worker.mjs', import.meta.url), {
      workerData: { bytes, maxAmountMinor: MAX_ENTRY_AMOUNT_MINOR.toString() }, transferList: [bytes.buffer as ArrayBuffer],
      execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: WECHAT_IMPORT_LIMITS.workerHeapMb, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
  }

  async parse(input: Buffer, { signal }: { signal?: AbortSignal } = {}): Promise<WechatParseResult> {
    if (!Buffer.isBuffer(input) || input.length === 0) throw new ImportParseError('INVALID_FILE');
    if (input.length > WECHAT_IMPORT_LIMITS.fileBytes) throw new ImportParseError('RESOURCE_LIMIT');
    if (signal?.aborted) throw new ImportParseError('PARSER_CANCELLED');
    if (this.active >= WECHAT_IMPORT_LIMITS.concurrent) throw new ImportParseError('PARSER_BUSY');
    this.active++;
    try {
      return await new Promise<WechatParseResult>((resolve, reject) => {
        const started = Date.now();
        let worker: Worker;
        try { worker = this.startWorker(new Uint8Array(input)); }
        catch { reject(new ImportParseError('WORKER_FAILED')); return; }
        let result: WechatParseResult | undefined, failure: ImportFailureCode | undefined;
        const stop = (code: ImportFailureCode): void => {
          failure ??= code;
          void worker.terminate().catch(() => { /* exit/error handlers settle the operation */ });
        };
        const timer = setTimeout(() => stop('PARSER_TIMEOUT'), Math.max(1, this.timeoutMs - (Date.now() - started)));
        const cancel = (): void => stop('PARSER_CANCELLED');
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
        worker.on('message', (message: unknown) => {
          if (!message || typeof message !== 'object' || result || failure) { stop('WORKER_FAILED'); return; }
          if ('failure' in message && IMPORT_FAILURE_CODES.includes(message.failure as ImportFailureCode)) {
            failure = message.failure as ImportFailureCode;
          } else if ('result' in message && message.result && typeof message.result === 'object'
            && 'format' in message.result && message.result.format === 'wechat-detail-v1'
            && 'sourceColumns' in message.result && !!message.result.sourceColumns
            && typeof message.result.sourceColumns === 'object' && !Array.isArray(message.result.sourceColumns)
            && 'rows' in message.result && Array.isArray(message.result.rows) && message.result.rows.length <= WECHAT_IMPORT_LIMITS.rows) {
            result = message.result as WechatParseResult;
          } else stop('WORKER_FAILED');
        });
        worker.once('error', () => { failure ??= 'WORKER_FAILED'; });
        // Capacity, timer and abort listener live until the worker has actually stopped.
        worker.once('exit', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          if (Date.now() - started >= this.timeoutMs && !failure) failure = 'PARSER_TIMEOUT';
          if (failure) reject(new ImportParseError(failure));
          else if (code !== 0 || !result) reject(new ImportParseError('WORKER_FAILED'));
          else resolve(result);
        });
      });
    } finally { this.active--; }
  }
}
