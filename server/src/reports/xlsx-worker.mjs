import { parentPort, workerData } from 'node:worker_threads';
import { buildXlsx } from './xlsx-writer.mjs';

try {
  const bytes = buildXlsx(workerData.report);
  // Copy into an exactly-sized ArrayBuffer; transferring a pooled Buffer view
  // would detach unrelated bytes that share the same pool.
  const output = new Uint8Array(bytes);
  parentPort.postMessage({ result: output }, [output.buffer]);
} catch (error) {
  parentPort.postMessage({
    failure: error?.code === 'REPORT_LIMIT_EXCEEDED' ? 'REPORT_LIMIT_EXCEEDED' : 'GENERATION_FAILED',
  });
} finally {
  parentPort.close();
}
