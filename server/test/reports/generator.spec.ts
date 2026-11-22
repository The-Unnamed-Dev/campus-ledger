import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { ReportGenerationError, ReportGenerator } from '../../src/reports/report-generator.js';
import { REPORT_LIMITS, type ReportFormat, type ReportModel } from '../../src/reports/report-model.js';
import { unzipFixture } from '../imports/xlsx-fixture.js';
import { pdfText, readPdf } from './pdf-fixture.mjs';

const zero = { income: '0.00', expense: '0.00', balance: '0.00' };

function model(overrides: Partial<ReportModel> = {}): ReportModel {
  return {
    period: 'month', year: 2026, month: 12, granularity: 'day',
    start: '2026-12-01', endInclusive: '2026-12-31',
    generatedAt: '2026-12-31T12:00:00.000Z',
    totals: zero,
    categories: [],
    trend: Array.from({ length: 31 }, (_, index) => ({
      bucket: `2026-12-${String(index + 1).padStart(2, '0')}`, ...zero,
    })),
    ...overrides,
  };
}

class ControlledGenerator extends ReportGenerator {
  readonly workers: Worker[] = [];
  constructor(
    private readonly mode: string,
    protected override readonly timeoutMs: number = 2000,
    private readonly format: ReportFormat = 'xlsx',
  ) {
    super();
  }

  protected override startWorker(report: ReportModel): Worker {
    const worker = new Worker(new URL('./worker-fixture.mjs', import.meta.url), {
      workerData: { mode: this.mode, report, format: this.format }, execArgv: [], env: {},
    });
    this.workers.push(worker);
    return worker;
  }
}

class CountingGenerator extends ReportGenerator {
  starts = 0;
  protected override startWorker(report: ReportModel, format: ReportFormat): Worker {
    this.starts += 1;
    return super.startWorker(report, format);
  }
}

describe('受限报表生成工作线程', () => {
  it('生产工作线程生成可解包 XLSX 并正常退出', async () => {
    const bytes = await new ReportGenerator().generate(model(), 'xlsx');
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
    expect(bytes.length).toBeLessThanOrEqual(REPORT_LIMITS.fileBytes);
    const parts = unzipFixture(bytes);
    expect(parts.has('xl/worksheets/sheet1.xml')).toBe(true);
    expect(parts.has('xl/worksheets/sheet2.xml')).toBe(true);
    expect(parts.has('xl/worksheets/sheet3.xml')).toBe(true);
  }, 20_000);

  it('生产工作线程生成可读 PDF 并正常退出', async () => {
    const bytes = await new ReportGenerator().generate(model({
      totals: { income: '1000.00', expense: '26.00', balance: '974.00' },
      categories: [
        { direction: 'income', name: '工资', amount: '1000.00', directionTotal: '1000.00', shareBps: 10000 },
        { direction: 'expense', name: '餐饮', amount: '26.00', directionTotal: '26.00', shareBps: 10000 },
      ],
    }), 'pdf');
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(bytes.length).toBeLessThanOrEqual(REPORT_LIMITS.fileBytes);
    const text = pdfText(bytes);
    expect(text).toContain('青禾记账统计报表');
    expect(text).toContain('工资');
    expect(text).toContain('1000.00');
    expect(readPdf(bytes).pages.length).toBeGreaterThan(0);
  }, 30_000);

  it('两种格式在同一份模型上产出各自文件头', async () => {
    const generator = new ReportGenerator();
    const xlsx = await generator.generate(model(), 'xlsx');
    const pdf = await generator.generate(model(), 'pdf');
    expect(xlsx.subarray(0, 2).toString()).toBe('PK');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.equals(xlsx)).toBe(false);
  }, 30_000);

  it('超出行数上限的模型在主线程拒绝，不启动工作线程', async () => {
    const generator = new CountingGenerator();
    const tooMany = model({
      categories: Array.from({ length: REPORT_LIMITS.categoryRows + 1 }, (_, index) => ({
        direction: 'expense' as const, name: `分类${index}`, amount: '0.01',
        directionTotal: '10.01', shareBps: 1,
      })),
    });
    await expect(generator.generate(tooMany, 'xlsx')).rejects.toMatchObject({ code: 'REPORT_LIMIT_EXCEEDED' });
    await expect(generator.generate(tooMany, 'pdf')).rejects.toMatchObject({ code: 'REPORT_LIMIT_EXCEEDED' });
    expect(generator.starts).toBe(0);
  });

  it('已取消的请求不启动工作线程', async () => {
    const generator = new CountingGenerator();
    await expect(generator.generate(model(), 'xlsx', { signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'REPORT_CANCELLED' });
    await expect(generator.generate(model(), 'pdf', { signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'REPORT_CANCELLED' });
    expect(generator.starts).toBe(0);
  });

  it('取消正在运行的线程，等待退出后再结束', async () => {
    const generator = new ControlledGenerator('hang');
    const abort = new AbortController();
    const pending = generator.generate(model(), 'xlsx', { signal: abort.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'REPORT_CANCELLED' });
    await once(generator.workers[0]!, 'online');
    abort.abort();
    await rejected;
    expect(generator.workers[0]!.threadId).toBe(-1);
  });

  it('挂起线程超时并被终止，预算可复用', async () => {
    const generator = new ControlledGenerator('hang', 180);
    await expect(generator.generate(model(), 'xlsx')).rejects.toMatchObject({ code: 'REPORT_GENERATION_TIMEOUT' });
    expect(generator.workers[0]!.threadId).toBe(-1);
    await expect(generator.generate(model(), 'xlsx')).rejects.toMatchObject({ code: 'REPORT_GENERATION_TIMEOUT' });
    expect(generator.workers[1]!.threadId).toBe(-1);
  });

  it('PDF 挂起线程同样被超时终止', async () => {
    const generator = new ControlledGenerator('hang', 180, 'pdf');
    await expect(generator.generate(model(), 'pdf')).rejects.toMatchObject({ code: 'REPORT_GENERATION_TIMEOUT' });
    expect(generator.workers[0]!.threadId).toBe(-1);
  });

  it('线程发回结果但未退出仍受超时约束，不提前释放', async () => {
    const generator = new ControlledGenerator('late-exit', 300);
    await expect(generator.generate(model(), 'xlsx')).rejects.toMatchObject({ code: 'REPORT_GENERATION_TIMEOUT' });
    expect(generator.workers[0]!.threadId).toBe(-1);
  });

  it.each(['crash', 'exit', 'empty', 'malformed'])('线程%s返回稳定失败，不泄露内部错误', async (mode) => {
    const generator = new ControlledGenerator(mode);
    await expect(generator.generate(model(), 'xlsx')).rejects.toMatchObject({
      name: 'ReportGenerationError', code: 'REPORT_GENERATION_FAILED', message: 'REPORT_GENERATION_FAILED',
    });
    expect(generator.workers[0]!.threadId).toBe(-1);
  });

  it.each(['crash', 'exit', 'empty', 'malformed'])('PDF 线程%s同样返回稳定失败', async (mode) => {
    const generator = new ControlledGenerator(mode, 2000, 'pdf');
    await expect(generator.generate(model(), 'pdf')).rejects.toMatchObject({
      name: 'ReportGenerationError', code: 'REPORT_GENERATION_FAILED',
    });
    expect(generator.workers[0]!.threadId).toBe(-1);
  });

  it('线程启动失败也返回稳定失败', async () => {
    class CannotStart extends ReportGenerator {
      protected override startWorker(): Worker { throw new Error('synthetic spawn failure'); }
    }
    await expect(new CannotStart().generate(model(), 'xlsx')).rejects.toBeInstanceOf(ReportGenerationError);
    await expect(new CannotStart().generate(model(), 'pdf')).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  });

  it('生成期间主线程定时器持续响应', async () => {
    const started = new SharedArrayBuffer(4);
    const generator = new class extends ReportGenerator {
      protected override startWorker(report: ReportModel): Worker {
        return new Worker(new URL('./worker-fixture.mjs', import.meta.url), {
          workerData: { mode: 'spin', report, started }, execArgv: [], env: {},
        });
      }
    }();
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    try {
      const pending = generator.generate(model(), 'xlsx');
      while (Atomics.load(new Int32Array(started), 0) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(Atomics.load(new Int32Array(started), 0)).toBe(1);
      await pending;
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });

  it('用户文本含 XML 无法表示的字符时 XLSX 按生成失败处理', async () => {
    await expect(new ReportGenerator().generate(model({
      categories: [{
        direction: 'expense', name: '控制\u0000字符', amount: '1.00', directionTotal: '1.00', shareBps: 10000,
      }],
    }), 'xlsx')).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  }, 20_000);

  it('字体不覆盖的字符使 PDF 生成失败而不是画出缺字', async () => {
    await expect(new ReportGenerator().generate(model({
      categories: [{
        direction: 'expense', name: 'emoji🍜分类', amount: '1.00', directionTotal: '1.00', shareBps: 10000,
      }],
    }), 'pdf')).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  }, 30_000);
});
