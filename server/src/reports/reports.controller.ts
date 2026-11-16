import { Controller, Get, MethodNotAllowedException, Req, Res } from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { rejectQueryBody } from '../common/http/query-body.js';
import { markRawResponse, type RawResponseMarker } from '../common/http/raw-response.js';
import { reportAuthenticationFailed, reportUnavailable } from './report-errors.js';
import { ReportExportService, type PreparedReport } from './report-export.service.js';
import { parseReportQuery } from './report-query.js';

interface ReportRequest extends AuthenticatedRequest {
  originalUrl: string;
  method: string;
  body?: unknown;
  headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string };
  once(event: 'aborted', listener: () => void): unknown;
  removeListener(event: 'aborted', listener: () => void): unknown;
}

interface FileResponse extends RawResponseMarker {
  statusCode: number;
  writableEnded: boolean;
  writableFinished: boolean;
  destroyed: boolean;
  setHeader(name: string, value: string): void;
  once(event: 'finish' | 'close', listener: () => void): unknown;
  removeListener(event: 'finish' | 'close', listener: () => void): unknown;
  end(value?: Buffer): void;
  destroy(): void;
}

@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportExportService) {}

  @Get('statistics')
  async statistics(@Req() request: ReportRequest, @Res() response: FileResponse): Promise<void> {
    // The connection may already have closed while the session guard was waiting.
    if (response.destroyed) return;

    // Express dispatches HEAD to the GET handler. The global session guard runs
    // first, so an unauthenticated HEAD still gets 401; an authenticated one is
    // refused here before query parsing or any database work.
    if (request.method === 'HEAD') throw new MethodNotAllowedException('导出接口不支持 HEAD 请求');
    if (!request.identity) throw reportAuthenticationFailed();
    rejectQueryBody(request);
    const query = parseReportQuery(request.originalUrl);

    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    const onClose = (): void => {
      if (!response.writableFinished) abort.abort();
    };
    request.once('aborted', onAbort);
    response.once('close', onClose);

    try {
      await this.reports.export(
        request.identity,
        query,
        (file, deadline) => this.deliver(response, file, abort.signal, deadline),
        abort.signal,
      );
    } finally {
      request.removeListener('aborted', onAbort);
      response.removeListener('close', onClose);
    }
  }

  private deliver(
    response: FileResponse,
    file: PreparedReport,
    signal: AbortSignal,
    deadline: number,
  ): Promise<void> {
    if (signal.aborted || response.writableEnded || response.destroyed) return Promise.resolve();

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // The total request budget expired before the first byte. Nothing has been
      // sent, so this stays a JSON 503 through the normal error outlet.
      throw reportUnavailable();
    }

    markRawResponse(response);
    response.statusCode = 200;
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    response.setHeader('Content-Length', String(file.bytes.length));
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        response.removeListener('finish', done);
        response.removeListener('close', done);
        resolve();
      };
      // Once the first byte is sent the response cannot be replaced by JSON;
      // keep the slot until the transfer finishes or the destroyed socket closes.
      const timer = setTimeout(() => response.destroy(), remaining);
      response.once('finish', done);
      response.once('close', done);
      try {
        response.end(file.bytes);
      } catch {
        // The socket went away between the final check and the write; there is
        // no pre-send JSON left to emit once bytes may have been written.
        response.destroy();
      }
    });
  }
}
