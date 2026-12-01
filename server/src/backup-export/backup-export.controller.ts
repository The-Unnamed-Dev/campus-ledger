import { Body, Controller, Get, Headers, HttpCode, MethodNotAllowedException, Param, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import { pipeline } from 'node:stream';
import { unavailable } from '../auth/auth-error.js';
import { requestKey } from '../auth/registration.dto.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import type { Identity } from '../auth/session.service.js';
import { markRawResponse, type RawResponseMarker } from '../common/http/raw-response.js';
import { BackupExportService, type BinaryStreamArtifact } from './backup-export.service.js';
import { BeforeCursorQuery, CreateAccountExportDto, JobIdParam, TriggerBackupDto } from './backup-export.types.js';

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

function sendBinaryStream(response: StreamResponse, artifact: BinaryStreamArtifact): Promise<boolean> {
  if (response.writableEnded || response.destroyed) {
    artifact.stream.destroy();
    return Promise.resolve(false);
  }
  markRawResponse(response);
  response.statusCode = 200;
  response.setHeader('Content-Type', artifact.contentType);
  response.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
  response.setHeader('Content-Length', String(artifact.bytes));
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');

  return new Promise<boolean>((resolve) => {
    pipeline(artifact.stream, response, (error) => {
      resolve(!error);
    });
  });
}

@Controller('admin')
export class BackupExportController {
  constructor(private readonly service: BackupExportService) {}

  @Get('backup-export/capabilities')
  capabilities(@Req() req: AuthenticatedRequest) {
    return this.service.capabilities(actor(req));
  }

  @Get('backup-export/audit')
  audit(@Req() req: AuthenticatedRequest, @Query() query: BeforeCursorQuery) {
    return this.service.listAudit(actor(req), query.before);
  }

  @Get('backups')
  listBackups(@Req() req: AuthenticatedRequest, @Query() query: BeforeCursorQuery) {
    return this.service.listBackups(actor(req), query.before);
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
  listAccountExports(@Req() req: AuthenticatedRequest, @Query() query: BeforeCursorQuery) {
    return this.service.listAccountExports(actor(req), query.before);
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
