import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import { SessionService } from '../../src/auth/session.service.js';
import { configureApp } from '../../src/bootstrap.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { ReportGenerationError, ReportGenerator } from '../../src/reports/report-generator.js';

const token = randomBytes(32).toString('base64url');
const tokenA = randomBytes(32).toString('base64url');
const tokenB = randomBytes(32).toString('base64url');
const tokenC = randomBytes(32).toString('base64url');
const identity = { userId: 'trusted-owner', sessionId: 'trusted-session' };
const identities = new Map([
  [tokenA, { userId: 'owner-a', sessionId: 'session-a' }],
  [tokenB, { userId: 'owner-b', sessionId: 'session-b' }],
  [tokenC, { userId: 'owner-c', sessionId: 'session-c' }],
]);
const idA = 'a'.repeat(32);
const idB = 'b'.repeat(32);
const generated = Buffer.from('PK\u0003\u0004report-bytes');

type TrendRow = { bucket: string; incomeMinor: string; expenseMinor: string };
type CategoryRow = { direction: string; categoryId: string | null; name: string | null; amountMinor: string };

interface Result {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: { data?: unknown; error?: { code?: string } } | undefined;
}

describe('报表导出 HTTP 合约', () => {
  let app: INestApplication;
  let port: number;
  let trendRows: TrendRow[] = [];
  let categoryRows: CategoryRow[] = [];
  let transactionCount = 0;
  let failTransaction: number | null = null;
  let authFailure: number | null = null;

  const tx = {
    $queryRaw: jest.fn(async (query: { sql?: string }) => {
      const sql = typeof query?.sql === 'string' ? query.sql : '';
      if (sql.includes('AS bucket')) return trendRows;
      if (sql.includes('AS categoryId')) return categoryRows;
      return [];
    }),
  };
  const prisma = {
    $transaction: jest.fn(async (work: (client: typeof tx) => unknown) => {
      transactionCount += 1;
      if (failTransaction === transactionCount) throw new Error('synthetic database failure');
      return work(tx);
    }),
  };
  const sessions = {
    authenticate: jest.fn(async (bearer: string) => identities.get(bearer) ?? identity),
    authorizeWrite: jest.fn(async (_client: unknown, _identity: unknown) => {
      if (authFailure === transactionCount) throw new AuthProblem('AUTHENTICATION_FAILED');
    }),
    authorizeRead: jest.fn(async () => {}),
  };
  const generator = { generate: jest.fn(async (_report: unknown, _format: string) => generated) };

  const call = (
    path: string,
    { bearer = token, method = 'GET', body, chunked = false }:
    { bearer?: string; method?: string; body?: string; chunked?: boolean } = {},
  ): Promise<Result> => new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (chunked) headers['Transfer-Encoding'] = 'chunked';
      else headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const request = httpRequest({ host: '127.0.0.1', port, path, method, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const type = String(response.headers['content-type'] ?? '');
        let json: Result['json'];
        if (type.includes('application/json') && bytes.length > 0) {
          try { json = JSON.parse(bytes.toString('utf8')) as Result['json']; } catch { json = undefined; }
        }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: bytes, json });
      });
    });
    request.on('error', reject);
    if (body !== undefined && method !== 'HEAD') {
      if (chunked) {
        const pivot = Math.max(1, Math.floor(body.length / 2));
        request.write(body.slice(0, pivot));
        request.write(body.slice(pivot));
      } else {
        request.write(body);
      }
    }
    request.end();
  });

  const month = 'format=xlsx&period=month&year=2026&month=12';
  const reportPath = (query: string) => `/reports/statistics?${query}`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SessionService).useValue(sessions)
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(ReportGenerator).useValue(generator)
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.listen(0);
    const address = app.getHttpServer().address() as AddressInfo;
    port = address.port;
  });

  afterAll(async () => app?.close());

  beforeEach(() => {
    jest.clearAllMocks();
    transactionCount = 0;
    failTransaction = null;
    authFailure = null;
    trendRows = [
      { bucket: '2026-12-01', incomeMinor: '100000', expenseMinor: '0' },
      { bucket: '2026-12-31', incomeMinor: '0', expenseMinor: '2600' },
    ];
    categoryRows = [
      { direction: 'income', categoryId: idA, name: '工资', amountMinor: '100000' },
      { direction: 'expense', categoryId: idB, name: '餐饮', amountMinor: '1000' },
      { direction: 'expense', categoryId: null, name: null, amountMinor: '1600' },
    ];
    generator.generate.mockReset();
    generator.generate.mockImplementation(async () => generated);
  });

  it('月度成功响应是完整二进制文件，头正确且不进入 JSON 包装', async () => {
    const response = await call(reportPath(month));
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(response.headers['content-disposition']).toBe('attachment; filename="campus-ledger-report-2026-12.xlsx"');
    expect(response.headers['content-length']).toBe(String(generated.length));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body.equals(generated)).toBe(true);
    expect(response.json).toBeUndefined();

    expect(transactionCount).toBe(2);
    expect(sessions.authorizeWrite).toHaveBeenCalledTimes(2);
    const model = generator.generate.mock.calls[0]![0] as {
      categories: Array<{ name: string }>; trend: unknown[]; generatedAt: string;
    };
    expect(model.categories.map((item) => item.name)).toEqual(['工资', '未分类', '餐饮']);
    expect(model.trend).toHaveLength(31);
    expect(JSON.stringify(model)).not.toMatch(/categoryId|"a{32}"|"b{32}"/);
  });

  it('年度文件名省略月份，并输出 12 个趋势节点', async () => {
    trendRows = [];
    categoryRows = [];
    const response = await call(reportPath('format=xlsx&period=year&year=2026'));
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toBe('attachment; filename="campus-ledger-report-2026.xlsx"');
    const model = generator.generate.mock.calls[0]![0] as { trend: unknown[]; categories: unknown[] };
    expect(model.trend).toHaveLength(12);
    expect(model.categories).toHaveLength(0);
  });

  it('PDF 成功响应使用 application/pdf 与 .pdf 下载名', async () => {
    const pdfBytes = Buffer.from('%PDF-1.3\npdf-report-bytes');
    generator.generate.mockImplementation(async () => pdfBytes);
    const response = await call(reportPath('format=pdf&period=month&year=2026&month=12'));
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(response.headers['content-disposition']).toBe('attachment; filename="campus-ledger-report-2026-12.pdf"');
    expect(response.headers['content-length']).toBe(String(pdfBytes.length));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body.equals(pdfBytes)).toBe(true);
    expect(response.json).toBeUndefined();
    // Both formats take the same snapshot and session recheck.
    expect(transactionCount).toBe(2);
    expect(sessions.authorizeWrite).toHaveBeenCalledTimes(2);
  });

  it('PDF 年度下载名省略月份', async () => {
    trendRows = [];
    categoryRows = [];
    generator.generate.mockImplementation(async () => Buffer.from('%PDF-1.3\npdf'));
    const response = await call(reportPath('format=pdf&period=year&year=2026'));
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(response.headers['content-disposition']).toBe('attachment; filename="campus-ledger-report-2026.pdf"');
  });

  it('格式分派把 format 传给生成器，两种格式共用同一报表模型', async () => {
    const xlsx = await call(reportPath(month));
    expect(xlsx.status).toBe(200);
    const pdf = await call(reportPath('format=pdf&period=month&year=2026&month=12'));
    expect(pdf.status).toBe(200);
    expect(generator.generate.mock.calls[0]![1]).toBe('xlsx');
    expect(generator.generate.mock.calls[1]![1]).toBe('pdf');
    // Only the per-request generation timestamp differs: same period, same rows.
    const [xlsxModel, pdfModel] = [
      generator.generate.mock.calls[0]![0] as Record<string, unknown>,
      generator.generate.mock.calls[1]![0] as Record<string, unknown>,
    ];
    expect({ ...pdfModel, generatedAt: 'fixed' }).toEqual({ ...xlsxModel, generatedAt: 'fixed' });
    expect(typeof xlsxModel.generatedAt).toBe('string');
  });

  it('PDF 生成失败返回 503，不发送文件头', async () => {
    generator.generate.mockImplementation(async () => {
      throw new ReportGenerationError('REPORT_GENERATION_FAILED');
    });
    const response = await call(reportPath('format=pdf&period=month&year=2026&month=12'));
    expect(response.status).toBe(503);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json?.error?.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('PDF 生成超限返回 422，不截断文件', async () => {
    generator.generate.mockImplementation(async () => {
      throw new ReportGenerationError('REPORT_LIMIT_EXCEEDED');
    });
    const response = await call(reportPath('format=pdf&period=month&year=2026&month=12'));
    expect(response.status).toBe(422);
    expect(response.json?.error?.code).toBe('REPORT_LIMIT_EXCEEDED');
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('PDF 请求同样拒绝 HEAD 与请求体', async () => {
    const pdfQuery = 'format=pdf&period=month&year=2026&month=12';
    const head = await call(reportPath(pdfQuery), { method: 'HEAD' });
    expect(head.status).toBe(405);
    const body = await call(reportPath(pdfQuery), { body: '{"userId":"victim"}' });
    expect(body.status).toBe(400);
    expect(body.json?.error?.code).toBe('INVALID_REQUEST');
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('空周期仍生成成功，零节点与空分类由快照给出', async () => {
    trendRows = [];
    categoryRows = [];
    const response = await call(reportPath(month));
    expect(response.status).toBe(200);
    const model = generator.generate.mock.calls[0]![0] as { totals: unknown; trend: unknown[] };
    expect(model.totals).toEqual({ income: '0.00', expense: '0.00', balance: '0.00' });
    expect(model.trend).toHaveLength(31);
  });

  it('既有 JSON 接口仍使用 { data } 包装', async () => {
    trendRows = [];
    const response = await call('/statistics/overview?period=month&year=2024&month=2');
    expect(response.status).toBe(200);
    expect(response.json).toHaveProperty('data');
    expect((response.json as { data: { trend: unknown[] } }).data.trend).toHaveLength(29);
  });

  it.each([
    '',
    'format=docx&period=month&year=2024&month=2',
    'format=PDF&period=month&year=2024&month=2',
    'format=pdf&period=month&year=2024',
    'format=pdf&period=year&year=2024&month=2',
    'format=pdf&period=year&year=2024&ownerId=victim',
    'format=pdf&period=year&year=2024&format=pdf',
    'format=xlsx&period=month&year=2024',
    'format=xlsx&period=year&year=2024&month=2',
    'format=xlsx&period=month&year=2024&month=13',
    'format=xlsx&period=year&year=2024&ownerId=victim',
    'format=xlsx&period=year&year=2024&format=xlsx',
  ])('非法查询 %s 在读取数据库前返回 400', async (query) => {
    const response = await call(reportPath(query));
    expect(response.status).toBe(400);
    expect(response.json?.error?.code).toBe('INVALID_REQUEST');
    expect(transactionCount).toBe(0);
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('GET 携带请求体返回 400，不进入快照', async () => {
    const response = await call(reportPath(month), { body: '{"userId":"victim"}' });
    expect(response.status).toBe(400);
    expect(response.json?.error?.code).toBe('INVALID_REQUEST');
    expect(transactionCount).toBe(0);
  });

  it('语法错误的 JSON 请求体仍返回 400 INVALID_REQUEST，不进入快照', async () => {
    const response = await call(reportPath(month), { body: '{' });
    expect(response.status).toBe(400);
    expect(response.json?.error?.code).toBe('INVALID_REQUEST');
    expect(transactionCount).toBe(0);
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('chunked 请求体返回 400 INVALID_REQUEST，不进入快照', async () => {
    const response = await call(reportPath(month), { body: '{}', chunked: true });
    expect(response.status).toBe(400);
    expect(response.json?.error?.code).toBe('INVALID_REQUEST');
    expect(transactionCount).toBe(0);
  });

  it('无令牌返回 401，不发送文件头', async () => {
    const response = await call(reportPath(month), { bearer: '' });
    expect(response.status).toBe(401);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json?.error?.code).toBe('AUTHENTICATION_FAILED');
  });

  it('会话校验期间客户端断开时，跳过快照与生成', async () => {
    const server: Server = app.getHttpServer();
    const closed = new Promise<void>((resolve) => {
      server.prependOnceListener('request', (_request, response) => response.once('close', resolve));
    });
    const enteredAuth = new Promise<void>((resolve) => {
      sessions.authenticate.mockImplementationOnce(async () => {
        resolve();
        await closed;
        return identity;
      });
    });
    const client = httpRequest({
      host: '127.0.0.1', port, path: reportPath(month),
      headers: { Authorization: `Bearer ${token}` }, agent: false,
    });
    client.on('error', () => {});
    client.end();
    await enteredAuth;
    client.destroy();
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(generator.generate).not.toHaveBeenCalled();
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('快照事务内会话失效返回 401，丢弃文件并释放容量', async () => {
    authFailure = 1;
    const response = await call(reportPath(month));
    expect(response.status).toBe(401);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.json?.error?.code).toBe('AUTHENTICATION_FAILED');
    expect(generator.generate).not.toHaveBeenCalled();

    authFailure = null;
    transactionCount = 0;
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('发送前复核会话失效返回 401，不发送文件头或字节并释放容量', async () => {
    authFailure = 2;
    const response = await call(reportPath(month));
    expect(response.status).toBe(401);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.json?.error?.code).toBe('AUTHENTICATION_FAILED');
    expect(generator.generate).toHaveBeenCalledTimes(1);

    authFailure = null;
    transactionCount = 0;
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('快照数据库失败返回 503，恢复后可再次下载', async () => {
    failTransaction = 1;
    const response = await call(reportPath(month));
    expect(response.status).toBe(503);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.json).toEqual({ error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' } });
    expect(generator.generate).not.toHaveBeenCalled();

    failTransaction = null;
    transactionCount = 0;
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('发送前复核数据库失败返回 503，不发送文件头并释放容量', async () => {
    failTransaction = 2;
    const response = await call(reportPath(month));
    expect(response.status).toBe(503);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(generator.generate).toHaveBeenCalledTimes(1);

    failTransaction = null;
    transactionCount = 0;
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('生成失败或超限在发送前返回明确错误，下一次请求可恢复', async () => {
    generator.generate.mockRejectedValueOnce(new ReportGenerationError('REPORT_GENERATION_FAILED'));
    const failed = await call(reportPath(month));
    expect(failed.status).toBe(503);
    expect(failed.headers['content-disposition']).toBeUndefined();

    generator.generate.mockRejectedValueOnce(new ReportGenerationError('REPORT_LIMIT_EXCEEDED'));
    const limited = await call(reportPath(month));
    expect(limited.status).toBe(422);
    expect(limited.json?.error?.code).toBe('REPORT_LIMIT_EXCEEDED');
    expect(limited.headers['content-disposition']).toBeUndefined();

    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('分类行超过 1000 返回 422，不生成文件', async () => {
    categoryRows = Array.from({ length: 1001 }, () => ({
      direction: 'expense', categoryId: null, name: null, amountMinor: '1',
    }));
    const response = await call(reportPath(month));
    expect(response.status).toBe(422);
    expect(response.json?.error?.code).toBe('REPORT_LIMIT_EXCEEDED');
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('已认证 HEAD 被显式拒绝且不进入快照', async () => {
    const response = await call(reportPath(month), { method: 'HEAD' });
    expect(response.status).toBe(405);
    expect(transactionCount).toBe(0);
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('无令牌 HEAD 仍先按鉴权返回 401，不进入快照', async () => {
    const response = await call(reportPath(month), { method: 'HEAD', bearer: '' });
    expect(response.status).toBe(401);
    expect(transactionCount).toBe(0);
    expect(generator.generate).not.toHaveBeenCalled();
  });

  it('同一用户在途导出最多一个，超限返回 429 且不排队', async () => {
    const pending: Array<(value: Buffer<ArrayBuffer>) => void> = [];
    generator.generate.mockImplementation(() => new Promise<Buffer<ArrayBuffer>>((resolve) => { pending.push(resolve); }));
    const first = call(reportPath(month));
    while (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await call(reportPath(month));
    expect(second.status).toBe(429);
    expect(second.json?.error?.code).toBe('RATE_LIMITED');
    expect(second.headers['retry-after']).toBe('1');
    pending[0]!(generated);
    expect((await first).status).toBe(200);

    generator.generate.mockImplementation(async () => generated);
    expect((await call(reportPath(month))).status).toBe(200);
  });

  it('进程内在途导出最多两个，第三个用户返回 429', async () => {
    const pending: Array<(value: Buffer<ArrayBuffer>) => void> = [];
    generator.generate.mockImplementation(() => new Promise<Buffer<ArrayBuffer>>((resolve) => { pending.push(resolve); }));
    const first = call(reportPath(month), { bearer: tokenA });
    const second = call(reportPath(month), { bearer: tokenB });
    while (pending.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    const third = await call(reportPath(month), { bearer: tokenC });
    expect(third.status).toBe(429);
    expect(third.json?.error?.code).toBe('RATE_LIMITED');
    for (const resolve of pending) resolve(generated);
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  it('并发槽跨格式共用：xlsx 在途时同一用户的 pdf 请求返回 429', async () => {
    const pending: Array<(value: Buffer<ArrayBuffer>) => void> = [];
    generator.generate.mockImplementation(() => new Promise<Buffer<ArrayBuffer>>((resolve) => { pending.push(resolve); }));
    const first = call(reportPath(month));
    while (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await call(reportPath('format=pdf&period=month&year=2026&month=12'));
    expect(second.status).toBe(429);
    expect(second.json?.error?.code).toBe('RATE_LIMITED');
    pending[0]!(generated);
    expect((await first).status).toBe(200);

    generator.generate.mockImplementation(async () => generated);
    expect((await call(reportPath('format=pdf&period=month&year=2026&month=12'))).status).toBe(200);
  });
});
