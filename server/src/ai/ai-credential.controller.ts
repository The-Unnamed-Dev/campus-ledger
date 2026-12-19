import { validAdminPage } from '../common/admin-page.js';
import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { credentialOperationKey, invalidCredentialRequest, parseCredentialChange } from './ai-credential-input.js';
import { AiCredentialService } from './ai-credential.service.js';
import { AiDecision } from './ai-input.js';

type Request = AuthenticatedRequest & { originalUrl: string; headers: Record<string, string | string[] | undefined> };
function actor(request: Request, allowQuery = false) {
  if (!request.identity) throw new AuthProblem('AUTHENTICATION_FAILED');
  if (!allowQuery && request.originalUrl.includes('?')) throw invalidCredentialRequest();
  return request.identity;
}

@Controller('admin/ai-credentials')
export class AiCredentialController {
  constructor(private readonly service: AiCredentialService) {}

  @Get()
  list(@Req() request: Request) { return this.service.list(actor(request)); }

  @Get('audit')
  audit(@Req() request: Request) {
    const params = new URL(request.originalUrl, 'http://localhost').searchParams;
    if (params.size > 1 || (params.size === 1 && !params.has('before') && !params.has('page'))) {
      throw invalidCredentialRequest();
    }
    const before = params.get('before');
    const page = params.get('page');
    if (page !== null && !validAdminPage(page)) throw invalidCredentialRequest();
    if (before !== null && !/^[a-f0-9]{32}$/.test(before)) throw invalidCredentialRequest();
    return this.service.audit(actor(request, true), before ?? undefined, page ?? undefined);
  }

  @Get('operations/:key')
  get(@Req() request: Request, @Param('key') key: string) {
    return this.service.get(actor(request), credentialOperationKey(key));
  }

  @Post('operations')
  @HttpCode(200)
  async change(@Req() request: Request, @Body() body: unknown) {
    const result = await this.service.change(actor(request), credentialOperationKey(request.headers['idempotency-key']), parseCredentialChange(body));
    if (result.reason === 'configuration_conflict') {
      throw new AiDecision({ code: 'IDEMPOTENCY_CONFLICT', message: '密钥池配置已变更，请刷新并核对原操作', details: result }, 409);
    }
    return result;
  }
}
