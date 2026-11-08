import { BadRequestException, Body, ConflictException, Controller, Get, Headers, Param, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { ImportParseError } from './import-types.js';
import { ImportPreviewService } from './import-preview.service.js';

const invalid = () => new BadRequestException({ code: 'INVALID_REQUEST', message: '导入请求无效' });
const who = (request: AuthenticatedRequest) => { if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED'); return request.identity; };
const integer = (value: unknown, min: number, max: number) => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw invalid();
  const n = Number(value); if (!Number.isSafeInteger(n) || n < min || n > max) throw invalid(); return n;
};
const batchId = (id: string) => { if (!/^[a-f0-9]{32}$/.test(id)) throw invalid(); return id; };
function requireSingleHeader(request: IncomingMessage, name: string): void {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i]!.toLowerCase() === name) count++;
  if (count !== 1) throw invalid();
}

@Controller('imports')
export class ImportPreviewController {
  private active = 0;
  constructor(private readonly imports: ImportPreviewService) {}

  @Post()
  async upload(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string },
    @Headers('idempotency-key') key: unknown, @Res({ passthrough: true }) response: Pick<ServerResponse, 'setHeader' | 'once' | 'off'>) {
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    const identity = who(request), parsedKey = ledgerIdempotencyKey(key);
    if (request.originalUrl.includes('?') || request.headers['content-type'] !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') throw invalid();
    if (this.active >= 2) throw new ConflictException({ code: 'REQUEST_IN_PROGRESS', message: '导入繁忙，请稍后重试' });
    this.active++;
    const abort = new AbortController();
    const timer = setTimeout(() => { abort.abort(); request.destroy(); }, 30000);
    const file = Buffer.allocUnsafe(10 * 1024 * 1024); let size = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        if (part.length > file.length - size) throw new BadRequestException({ code: 'IMPORT_RESOURCE_LIMIT', message: '文件超过 10 MiB 限制' }); part.copy(file, size); size += part.length;
      }
      if (!size) throw invalid();
      clearTimeout(timer);
      const closed = () => abort.abort();
      request.once('aborted', closed);
      response.once('close', closed);
      try { return await this.imports.upload(identity, parsedKey, file.subarray(0, size), abort.signal); }
      catch (error) {
        if (error instanceof ImportParseError) {
          if (['PARSER_BUSY', 'PARSER_TIMEOUT', 'PARSER_CANCELLED', 'WORKER_FAILED'].includes(error.code)) throw new ServiceUnavailableException();
          const codes = { INVALID_FILE: 'IMPORT_FILE_INVALID', UNSUPPORTED_FORMAT: 'IMPORT_FORMAT_UNSUPPORTED',
            AMBIGUOUS_TABLE: 'IMPORT_FORMAT_UNSUPPORTED', UNSAFE_WORKBOOK: 'IMPORT_UNSAFE', RESOURCE_LIMIT: 'IMPORT_RESOURCE_LIMIT' } as const;
          const code = codes[error.code as keyof typeof codes];
          throw new BadRequestException({ code, message: '文件无效、不受支持或超过资源限制，请检查后重试' });
        }
        throw error;
      } finally { request.off('aborted', closed); response.off('close', closed); }
    } catch (error) { response.setHeader('Connection', 'close'); request.resume(); throw error; }
    finally { clearTimeout(timer); this.active--; }
  }

  @Get(':id')
  get(@Req() request: AuthenticatedRequest & { headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string } }, @Param('id') id: string, @Query() query: Record<string, unknown>) {
    if (request.headers['transfer-encoding'] || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) throw invalid();
    if (Object.keys(query).some((k) => !['version', 'offset', 'limit'].includes(k))) throw invalid();
    return this.imports.get(who(request), batchId(id), integer(query.version, 1, 2147483647),
      integer(query.offset ?? '0', 0, 10000), integer(query.limit ?? '100', 1, 100));
  }

  @Post(':id/cancel')
  cancel(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !('version' in body)) throw invalid();
    const version = (body as { version: unknown }).version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
    return this.imports.cancel(who(request), batchId(id), ledgerIdempotencyKey(key), version);
  }
}
