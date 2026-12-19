import { AdminPageQuery } from '../common/admin-page.js';
import { Body, Controller, Get, Headers, HttpCode, MethodNotAllowedException, Param, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import { once } from 'node:events';
import { finished, pipeline } from 'node:stream/promises';
import { unavailable } from '../auth/auth-error.js';
import { requestKey } from '../auth/registration.dto.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import type { Identity } from '../auth/session.service.js';
import { markRawResponse, type RawResponseMarker } from '../common/http/raw-response.js';
import { BackupExportService, type BinaryStreamArtifact, type DownloadTransferFailure } from './backup-export.service.js';
import { CreateAccountExportDto, JobIdParam, TriggerBackupDto } from './backup-export.types.js';

interface StreamResponse extends RawResponseMarker, NodeJS.WritableStream {
  statusCode: number;
  writableEnded: boolean;
  writableFinished: boolean;
  destroyed: boolean;
  setHeader(name: string, value: string): void;
  destroy(): this;
}

interface BackupRequest extends AuthenticatedRequest {
  method: string;
}

function actor(request: AuthenticatedRequest): Identity {
  if (!request.identity) throw unavailable();
  return request.identity;
}

export async function sendBinaryStream(
  response: StreamResponse,
  artifact: BinaryStreamArtifact,
): Promise<DownloadTransferFailure | null> {
  if (response.writableEnded || response.destroyed) {
    artifact.stream.destroy();
    return 'transfer_aborted';
  }
  markRawResponse(response);
  response.statusCode = 200;
  response.setHeader('Content-Type', artifact.contentType);
  response.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
  response.setHeader('Content-Length', String(artifact.bytes));
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');

  const client = new AbortController();
  const completed = finished(response, { cleanup: true }).then(
    () => true,
    () => {
      client.abort();
      return false;
    },
  );
  try {
    await pipeline(artifact.stream, async (source: AsyncIterable<Buffer>) => {
      let tail: Buffer | undefined;
      let bytes = 0;
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > artifact.bytes) throw new Error('artifact length exceeded');
        if (tail && !response.write(tail)) await once(response, 'drain', { signal: client.signal });
        tail = chunk;
      }
      if (bytes !== artifact.bytes) throw new Error('artifact length mismatch');

      // Keep the final bytes until EOF, then send them and finish the response together.
      if (tail) response.end(tail);
      else response.end();
      await completed;
    }, { signal: client.signal });
    return await completed ? null : 'transfer_aborted';
  } catch {
    return client.signal.aborted ? 'transfer_aborted' : 'artifact_corrupted';
  } finally {
    if (!response.writableFinished) response.destroy();
    await completed;
  }
}

@Controller('admin')
export class BackupExportController {
  constructor(private readonly service: BackupExportService) {}

  @Get('backup-export/capabilities')
  capabilities(@Req() req: AuthenticatedRequest) {
    return this.service.capabilities(actor(req));
  }

  @Get('backup-export/audit')
  audit(@Req() req: AuthenticatedRequest, @Query() query: AdminPageQuery) {
    return this.service.listAudit(actor(req), query);
  }

  @Get('backups')
  listBackups(@Req() req: AuthenticatedRequest, @Query() query: AdminPageQuery) {
    return this.service.listBackups(actor(req), query);
  }

  @Get('backups/:id')
  getBackup(@Req() req: AuthenticatedRequest, @Param() params: JobIdParam) {
    return this.service.getBackup(actor(req), params.id);
  }

  @Post('backups')
  @HttpCode(200)
  async triggerBackup(
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') key: unknown,
    @Body() body: TriggerBackupDto,
    @Res({ passthrough: true }) res: StreamResponse,
  ) {
    const result = await this.service.triggerBackup(actor(req), requestKey(key), body);
    if (!result.replayed && result.job.state === 'failed') {
      throw new ServiceUnavailableException();
    }
    res.statusCode = result.replayed ? 200 : result.job.state === 'running' ? 202 : 201;
    return result.job;
  }

  @Get('backups/:id/artifact')
  async downloadBackup(
    @Req() req: BackupRequest,
    @Param() params: JobIdParam,
    @Res() res: StreamResponse,
  ): Promise<void> {
    if (req.method === 'HEAD') throw new MethodNotAllowedException('下载接口不支持 HEAD 请求');
    await this.service.downloadBackupArtifact(actor(req), params.id, (artifact) => sendBinaryStream(res, artifact));
  }

  @Get('account-exports')
  listAccountExports(@Req() req: AuthenticatedRequest, @Query() query: AdminPageQuery) {
    return this.service.listAccountExports(actor(req), query);
  }

  @Get('account-exports/:id')
  getAccountExport(@Req() req: AuthenticatedRequest, @Param() params: JobIdParam) {
    return this.service.getAccountExport(actor(req), params.id);
  }

  @Post('account-exports')
  @HttpCode(200)
  async createAccountExport(
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') key: unknown,
    @Body() body: CreateAccountExportDto,
    @Res({ passthrough: true }) res: StreamResponse,
  ) {
    const result = await this.service.createAccountExport(actor(req), requestKey(key), body);
    res.statusCode = result.replayed ? 200 : 201;
    return result.job;
  }

  @Get('account-exports/:id/download')
  async downloadAccountExport(
    @Req() req: BackupRequest,
    @Param() params: JobIdParam,
    @Res() res: StreamResponse,
  ): Promise<void> {
    if (req.method === 'HEAD') throw new MethodNotAllowedException('下载接口不支持 HEAD 请求');
    await this.service.downloadAccountExport(actor(req), params.id, (artifact) => sendBinaryStream(res, artifact));
  }
}
