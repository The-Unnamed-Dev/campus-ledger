import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { ServiceUnavailableException } from '@nestjs/common';
import { ReportsController } from '../../src/reports/reports.controller.js';
import type { PreparedReport, ReportExportService } from '../../src/reports/report-export.service.js';
import { XLSX_CONTENT_TYPE } from '../../src/reports/report-model.js';

class FakeResponse extends EventEmitter {
  statusCode = 200;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  readonly headers = new Map<string, string>();

  setHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  end(): void {
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit('finish');
  }

  destroy(): void {
    this.destroyed = true;
    this.emit('close');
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

  it('传输超时销毁连接后，等待 close 才能释放并发槽', async () => {
    jest.useFakeTimers();
    try {
      const response = new FakeResponse();
      jest.spyOn(response, 'end').mockImplementation(() => { response.writableEnded = true; });
      const destroy = jest.spyOn(response, 'destroy').mockImplementation(() => { response.destroyed = true; });
      const released = jest.fn();
      const pending = controllerWith(Date.now() + 50)
        .statistics(new FakeRequest() as never, response as never).then(released);
      await jest.advanceTimersByTimeAsync(50);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(released).not.toHaveBeenCalled();
      response.emit('close');
      await pending;
      expect(released).toHaveBeenCalledTimes(1);
      expect(response.listenerCount('finish')).toBe(0);
      expect(response.listenerCount('close')).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
