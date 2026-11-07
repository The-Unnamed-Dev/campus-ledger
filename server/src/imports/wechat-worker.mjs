import { parentPort, workerData } from 'node:worker_threads';
import { parseWechatWorkbook } from './wechat-parser.mjs';

try {
  const result = await parseWechatWorkbook(Buffer.from(workerData.bytes), { maxAmountMinor: workerData.maxAmountMinor });
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ failure: ['INVALID_FILE', 'UNSUPPORTED_FORMAT', 'AMBIGUOUS_TABLE', 'UNSAFE_WORKBOOK', 'RESOURCE_LIMIT'].includes(error?.code)
    ? error.code : 'WORKER_FAILED' });
} finally { parentPort.close(); }
