import { parentPort, workerData } from 'node:worker_threads';
import { buildXlsx } from '../../src/reports/xlsx-writer.mjs';
import { buildPdf } from '../../src/reports/pdf-writer.mjs';

const started = workerData.started ? new Int32Array(workerData.started) : undefined;
if (started) Atomics.store(started, 0, 1);

const build = () => (workerData.format === 'pdf' ? buildPdf(workerData.report) : buildXlsx(workerData.report));

const send = async () => {
  const output = new Uint8Array(await build());
  parentPort.postMessage({ result: output }, [output.buffer]);
};

switch (workerData.mode) {
  case 'ok':
    await send();
    parentPort.close();
    break;
  case 'crash':
    throw new Error('fixture crash');
  case 'exit':
    process.exit(1);
    break;
  case 'empty':
    parentPort.postMessage({});
    parentPort.close();
    break;
  case 'malformed':
    parentPort.postMessage({ result: 'not-bytes' });
    parentPort.close();
    break;
  case 'hang':
    setInterval(() => { /* bounded by the generator timeout */ }, 1000);
    break;
  case 'late-exit':
    await send();
    setInterval(() => { /* result alone must not release capacity */ }, 1000);
    break;
  case 'spin': {
    const until = Date.now() + 400;
    while (Date.now() < until) { /* keep the worker CPU busy */ }
    await send();
    parentPort.close();
    break;
  }
  default:
    throw new Error(`unknown fixture mode ${workerData.mode}`);
}

