import { parentPort, workerData } from 'node:worker_threads';
import { parseWechatWorkbook } from '../../src/imports/wechat-parser.mjs';

if (workerData.mode === 'crash') throw new Error('synthetic decoder failure');
else if (workerData.mode === 'exit') process.exit(3);
else if (workerData.mode === 'empty') parentPort.close();
else if (workerData.mode === 'malformed') { parentPort.postMessage({ unexpected: true }); setInterval(() => {}, 1000); }
else if (workerData.mode === 'hang') setInterval(() => {}, 1000);
else {
  if (workerData.mode === 'spin') {
    Atomics.store(new Int32Array(workerData.started), 0, 1);
    const until = Date.now() + 600;
    while (Date.now() < until) { /* Deliberately occupy the worker CPU while HTTP runs on the parent. */ }
  }
  const result = await parseWechatWorkbook(Buffer.from(workerData.bytes), { maxAmountMinor: '999999999999' });
  parentPort.postMessage({ result });
  if (workerData.mode === 'late-exit') setInterval(() => {}, 1000);
  else parentPort.close();
}
