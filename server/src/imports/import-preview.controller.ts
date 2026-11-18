import { BadRequestException, Body, ConflictException, Controller, Get, Headers, Param, Patch, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { ledgerIdempotencyKey } from '../ledger/create-entry.dto.js';
import { ImportConfirmService } from './import-confirm.service.js';
import { ImportParseError } from './import-types.js';
import { ImportPreviewService, type PreviewPage, type RowUpdate } from './import-preview.service.js';
import { parseCorrections } from './import-review.js';

const invalid = () => new BadRequestException({ code: 'INVALID_REQUEST', message: '导入请求无效' });
const who = (request: AuthenticatedRequest) => { if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED'); return request.identity; };
const integer = (value: unknown, min: number, max: number) => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw invalid();
  const n = Number(value); if (!Number.isSafeInteger(n) || n < min || n > max) throw invalid(); return n;
};
const batchId = (id: string) => { if (!/^[a-f0-9]{32}$/.test(id)) throw invalid(); return id; };
const UPDATE_FIELDS = ['version', 'source', 'corrections', 'duplicateOverride', 'decision', 'saveMerchantAlias'];
/** Strict row-update body: declared fields only, a version and row locator, and at least one change. */
export function parseRowUpdate(body: unknown): RowUpdate {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>, keys = Object.keys(input);
  if (keys.some((name) => !UPDATE_FIELDS.includes(name))) throw invalid();
  const { version, source } = input;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid();
  const locator = source as Record<string, unknown>;
  if (Object.keys(locator).length !== 2 || typeof locator['sheet'] !== 'string' || typeof locator['row'] !== 'number'
    || !Number.isInteger(locator['row']) || locator['row'] < 1 || locator['row'] > 1048576) throw invalid();
  if (!['corrections', 'duplicateOverride', 'decision'].some((name) => Object.hasOwn(input, name))) throw invalid();
  if (Object.hasOwn(input, 'duplicateOverride') && typeof input['duplicateOverride'] !== 'boolean') throw invalid();
  if (Object.hasOwn(input, 'decision') && input['decision'] !== 'include' && input['decision'] !== 'skip') throw invalid();
  if (Object.hasOwn(input, 'saveMerchantAlias') && typeof input['saveMerchantAlias'] !== 'boolean') throw invalid();
  const corrections = Object.hasOwn(input, 'corrections') ? parseCorrections(input['corrections']) : undefined;
  if (input['saveMerchantAlias'] === true && (typeof corrections?.merchant !== 'string' || !corrections.merchant)) throw invalid();
  return { version, source: { sheet: locator['sheet'], row: locator['row'] },
    ...(corrections !== undefined ? { corrections } : {}),
    ...(Object.hasOwn(input, 'saveMerchantAlias') ? { saveMerchantAlias: input['saveMerchantAlias'] as boolean } : {}),
    ...(Object.hasOwn(input, 'duplicateOverride') ? { duplicateOverride: input['duplicateOverride'] as boolean } : {}),
    ...(Object.hasOwn(input, 'decision') ? { decision: input['decision'] as 'include' | 'skip' } : {}) };
}
/** Ordinal lists are capped by the batch size; duplicates and non-integers are rejected outright. */
function parseOrdinals(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10000) throw invalid();
  if (value.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 9999)) throw invalid();
  if (new Set(value).size !== value.length) throw invalid();
  return value as number[];
}
/**
 * Bulk-skip body: a version, plus either the exact rows the user ticked (`ordinals`) or the rows to
 * leave alone while skipping the rest of the review list (`except`). Neither = the whole review list.
 */
export function parseBulkSkip(body: unknown): { version: number; ordinals?: number[]; except?: number[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>, keys = Object.keys(input);
  if (keys.some((name) => !['version', 'ordinals', 'except'].includes(name))) throw invalid();
  if (Object.hasOwn(input, 'ordinals') && Object.hasOwn(input, 'except')) throw invalid();
  const version = input['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
  if (Object.hasOwn(input, 'ordinals')) return { version, ordinals: parseOrdinals(input['ordinals']) };
  if (Object.hasOwn(input, 'except')) return { version, except: parseOrdinals(input['except']) };
  return { version };
}
/**
 * Bulk-decide body: one decision for the ticked rows (`ordinals`), for everything in a tab except a few
 * removed ticks (`except` + `scope`), or for a whole tab (`scope` alone, defaults to the review list).
 */
export function parseBulkDecide(body: unknown): { version: number; decision: 'include' | 'skip';
  scope: 'review' | 'auto' | 'confirmed' | 'all'; ordinals?: number[]; except?: number[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((name) => !['version', 'decision', 'scope', 'ordinals', 'except'].includes(name))) throw invalid();
  if (Object.hasOwn(input, 'ordinals') && Object.hasOwn(input, 'except')) throw invalid();
  const version = input['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
  const rawDecision = input['decision'];
  if (rawDecision !== 'include' && rawDecision !== 'skip') throw invalid();
  const decision: 'include' | 'skip' = rawDecision;
  const rawScope = input['scope'] ?? 'review';
  if (rawScope !== 'review' && rawScope !== 'auto' && rawScope !== 'confirmed' && rawScope !== 'all') throw invalid();
  const parsed: { version: number; decision: 'include' | 'skip'; scope: 'review' | 'auto' | 'confirmed' | 'all' } =
    { version, decision, scope: rawScope as 'review' | 'auto' | 'confirmed' | 'all' };
  if (Object.hasOwn(input, 'ordinals')) return { ...parsed, ordinals: parseOrdinals(input['ordinals']) };
  if (Object.hasOwn(input, 'except')) return { ...parsed, except: parseOrdinals(input['except']) };
  return parsed;
}
function requireSingleHeader(request: IncomingMessage, name: string): void {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i]!.toLowerCase() === name) count++;
  if (count !== 1) throw invalid();
}

@Controller('imports')
export class ImportPreviewController {
  private active = 0;
  constructor(private readonly imports: ImportPreviewService, private readonly confirms: ImportConfirmService) {}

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

  @Get('confirmed-count')
  count(@Req() request: AuthenticatedRequest & { originalUrl: string }) {
    if (request.originalUrl.includes('?')) throw invalid();
    return this.imports.confirmedCount(who(request));
  }

  @Get(':id')
  get(@Req() request: AuthenticatedRequest & { headers: AuthenticatedRequest['headers'] & { 'content-length'?: string; 'transfer-encoding'?: string } }, @Param('id') id: string, @Query() query: Record<string, unknown>) {
    if (request.headers['transfer-encoding'] || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) throw invalid();
    if (Object.keys(query).some((k) => !['version', 'offset', 'limit', 'page', 'filter'].includes(k))) throw invalid();
    const limit = integer(query.limit ?? '100', 1, 100);
    let selection: PreviewPage;
    if (query.page === undefined) {
      if (query.filter !== undefined) throw invalid();
      selection = { offset: integer(query.offset ?? '0', 0, 10000), limit };
    } else {
      const filter = query.filter ?? 'all';
      if (query.offset !== undefined
        || (filter !== 'all' && filter !== 'review' && filter !== 'auto' && filter !== 'confirmed')) throw invalid();
      selection = { number: integer(query.page, 1, Math.ceil(10000 / limit)), limit, filter };
    }
    return this.imports.get(who(request), batchId(id), integer(query.version, 1, 2147483647), selection);
  }

  @Patch(':id/rows/:ordinal')
  updateRow(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string,
    @Param('ordinal') ordinal: string, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    return this.imports.updateRow(who(request), batchId(id), integer(ordinal, 0, 9999), ledgerIdempotencyKey(key), parseRowUpdate(body));
  }

  @Post(':id/rows/bulk-decide')
  bulkDecide(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string,
    @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    const { version, decision, scope, ordinals, except } = parseBulkDecide(body);
    return this.imports.bulkDecide(who(request), batchId(id), version, ledgerIdempotencyKey(key), decision,
      { scope, ordinals, except });
  }

  @Post(':id/rows/bulk-skip')
  bulkSkip(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string,
    @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    const { version, ordinals, except } = parseBulkSkip(body);
    return this.imports.bulkSkip(who(request), batchId(id), version, ledgerIdempotencyKey(key), ordinals, except);
  }

  @Post(':id/confirm')
  confirm(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string,
    @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !('version' in body)) throw invalid();
    const version = (body as { version: unknown }).version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
    return this.confirms.confirm(who(request), batchId(id), version, ledgerIdempotencyKey(key));
  }
  @Post(':id/apply-defaults')
  applyDefaults(@Req() request: IncomingMessage & AuthenticatedRequest & { originalUrl: string }, @Param('id') id: string,
    @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    if (request.originalUrl.includes('?')) throw invalid();
    requireSingleHeader(request, 'content-type'); requireSingleHeader(request, 'idempotency-key');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !('version' in body)) throw invalid();
    const version = (body as { version: unknown }).version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version >= 2147483647) throw invalid();
    return this.imports.applyDefaults(who(request), batchId(id), version, ledgerIdempotencyKey(key));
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
