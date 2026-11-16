import { jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import { ReportsController } from '../../src/reports/reports.controller.js';
import type { PreparedReport, ReportExportService } from '../../src/reports/report-export.service.js';
import { XLSX_CONTENT_TYPE } from '../../src/reports/report-model.js';

type Listener = () => void;

class FakeResponse {
  statusCode = 200;
  writableEnded = false;
  destroyed = false;
  readonly headers = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();

  setHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  once(event: string, listener: Listener): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  removeListener(event: string, listener: Listener): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((item) => item !== listener));
    return this;
  }

  end(): void {
    this.writableEnded = true;
    this.emit('finish');
  }

  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }

  private emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

class FakeRequest {
  method = 'GET';
  originalUrl = '/reports/statistics?format=xlsx&period=month&year=2026&month=12';
  headers = {};
  body: unknown = undefined;
  identity = { userId: 'owner', sessionId: 'session' };
  once(): this { return this; }
  removeListener(): this { return this; }
}

const file: PreparedReport = {
  bytes: Buffer.from('PK\u0003\u0004'),
  filename: 'campus-ledger-report-2026-12.xlsx',
  contentType: XLSX_CONTENT_TYPE,
};

function controllerWith(deadline: number): ReportsController {
  const service = {
    export: jest.fn(async (
      _identity: unknown,
      _query: unknown,
      deliver: (report: PreparedReport, expiresAt: number) => Promise<void>,
    ) => { await deliver(file, deadline); }),
  };
  return new ReportsController(service as unknown as ReportExportService);
}

describe('报表文件响应边界', () => {
  it('预算内发送完整文件与正确响应头', async () => {
    const response = new FakeResponse();
    await controllerWith(Date.now() + 5_000).statistics(new FakeRequest() as never, response as never);
    expect(response.statusCode).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(XLSX_CONTENT_TYPE);
    expect(response.headers.get('Content-Disposition')).toBe(
      'attachment; filename="campus-ledger-report-2026-12.xlsx"',
    );
    expect(response.headers.get('Content-Length')).toBe(String(file.bytes.length));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.writableEnded).toBe(true);
    expect(response.destroyed).toBe(false);
  });

  it('总预算在首字节前耗尽时返回 503，不发送任何文件头', async () => {
    const response = new FakeResponse();
    await expect(controllerWith(Date.now() - 1).statistics(new FakeRequest() as never, response as never))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(response.writableEnded).toBe(false);
    expect(response.headers.size).toBe(0);
  });
});
