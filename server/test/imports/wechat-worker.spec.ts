import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WechatBillParser, WECHAT_IMPORT_LIMITS } from '../../src/imports/wechat-bill-parser.js';
import { ROW, zip, workbook } from './xlsx-fixture.js';

class ControlledParser extends WechatBillParser {
  readonly workers: Worker[] = [];
  readonly started = new SharedArrayBuffer(4);
  constructor(private readonly mode: string, protected override readonly timeoutMs: number = 3000) { super(); }
  protected override startWorker(bytes: Uint8Array): Worker {
    const worker = new Worker(new URL('./worker-fixture.mjs', import.meta.url), {
      workerData: { mode: this.mode, bytes, started: this.started }, execArgv: [], env: {},
    });
    this.workers.push(worker);
    return worker;
  }
}

describe('受限微信解析工作线程 (#64)', () => {
  const bytes = zip(workbook());

  it('实际工作线程读取原格式脱敏文件并退出，输入Buffer不被转移或修改', async () => {
    const source = readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url));
    const before = Buffer.from(source);
    const result = await new WechatBillParser().parse(source);
    expect(result.summary).toEqual({ total: 151, ready: 145, needsConfirmation: 6, invalid: 0 });
    expect(source).toEqual(before);
  });

  it('调用方修改原始Buffer不能改变已提交的解析任务', async () => {
    const source = Buffer.from(bytes);
    const pending = new WechatBillParser().parse(source);
    source.fill(0);
    expect((await pending).summary.ready).toBe(1);
  });

  it('生产资源限制下可解析10000条，未超过30秒预算', async () => {
    const started = Date.now();
    const result = await new WechatBillParser().parse(zip(workbook({ rows: Array<typeof ROW>(10000).fill(ROW) })));
    expect(result.summary.ready).toBe(10000);
    expect(Date.now() - started).toBeLessThan(WECHAT_IMPORT_LIMITS.timeoutMs);
  });

  it('无效文件和超大文件在主线程快速拒绝，取消前置检查不启动worker', async () => {
    const parser = new ControlledParser('hang');
    await expect(parser.parse(Buffer.alloc(0))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    await expect(parser.parse(Buffer.alloc(WECHAT_IMPORT_LIMITS.fileBytes + 1))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await expect(parser.parse(bytes, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'PARSER_CANCELLED' });
    expect(parser.workers).toHaveLength(0);
    await expect(new WechatBillParser().parse(Buffer.from('damaged'))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('取消正在运行的线程，等待退出并释放容量与Abort监听器', async () => {
    const parser = new ControlledParser('hang');
    const controller = new AbortController();
    const pending = parser.parse(bytes, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'PARSER_CANCELLED' });
    await once(parser.workers[0]!, 'online');
    controller.abort();
    await rejected;
    expect(parser.workers[0]!.threadId).toBe(-1);
    // Repeated cancellations must not exhaust the two-worker budget.
    for (let i = 0; i < 3; i++) {
      const next = new AbortController();
      const task = parser.parse(bytes, { signal: next.signal });
      const check = expect(task).rejects.toMatchObject({ code: 'PARSER_CANCELLED' });
      next.abort(); await check;
    }
    expect(parser.workers.every((w) => w.threadId === -1)).toBe(true);
  });

  it('挂起线程超时且第三个并发请求拒绝，超时后容量可复用', async () => {
    const parser = new ControlledParser('hang', 180);
    const first = expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'PARSER_TIMEOUT' });
    const second = expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'PARSER_TIMEOUT' });
    await expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'PARSER_BUSY' });
    await Promise.all([first, second]);
    expect(parser.workers.every((w) => w.threadId === -1)).toBe(true);
    await expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'PARSER_TIMEOUT' });
  });

  it.each(['crash', 'exit', 'empty', 'malformed'])('真实线程%s返回稳定错误，既不泄露内部错误也不遗留线程', async (mode) => {
    const parser = new ControlledParser(mode);
    await expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'WORKER_FAILED', message: 'WORKER_FAILED' });
    expect(parser.workers[0]!.threadId).toBe(-1);
  });

  it('线程发回结果但未退出仍受预算约束，不提前释放容量', async () => {
    const parser = new ControlledParser('late-exit', 500);
    await expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'PARSER_TIMEOUT' });
    expect(parser.workers[0]!.threadId).toBe(-1);
  });

  it('worker启动失败不会泄漏并发名额', async () => {
    class CannotStart extends WechatBillParser {
      protected override startWorker(): Worker { throw new Error('synthetic spawn failure'); }
    }
    const parser = new CannotStart();
    for (let i = 0; i < 3; i++) await expect(parser.parse(bytes)).rejects.toMatchObject({ code: 'WORKER_FAILED', message: 'WORKER_FAILED' });
  });

  it('受控CPU解析期间主线程真实HTTP和定时器持续响应', async () => {
    const parser = new ControlledParser('spin');
    const server = createServer((_request, response) => { response.writeHead(200); response.end('alive'); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let ticks = 0, settled = false;
    const timer = setInterval(() => ticks++, 5);
    const task = parser.parse(bytes).finally(() => { settled = true; });
    try {
      const deadline = Date.now() + 1500;
      while (!Atomics.load(new Int32Array(parser.started), 0) && Date.now() < deadline) await delay(5);
      expect(Atomics.load(new Int32Array(parser.started), 0)).toBe(1);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server missing port');
      const response = await new Promise<string>((resolve, reject) => {
        get(`http://127.0.0.1:${address.port}/healthz`, (res) => {
          let body = ''; res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          res.on('end', () => resolve(body));
        }).on('error', reject);
      });
      expect(response).toBe('alive');
      expect(settled).toBe(false);
      expect(ticks).toBeGreaterThan(0);
      expect((await task).summary.ready).toBe(1);
    } finally {
      clearInterval(timer);
      await task;
      server.close();
      await once(server, 'close');
    }
    expect(parser.workers[0]!.threadId).toBe(-1);
  });
});
