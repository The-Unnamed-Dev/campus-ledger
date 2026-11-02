import { BadRequestException, CanActivate, Controller, ExecutionContext, Headers, HttpCode, Injectable, Post, Body, UseGuards, Inject } from '@nestjs/common';
import { isIP } from 'node:net';
import { AUTH_CONFIG, type AuthConfig } from './auth-config.js';
import { unavailable } from './auth-error.js';
import { AuthRateLimiter } from './auth-rate-limiter.js';
import { ConfirmRegistrationDto, RegistrationDto, requestKey } from './registration.dto.js';
import { RegistrationService } from './registration.service.js';
import { Public } from './session.guard.js';

const SOURCE_CHECKED = Symbol('AUTH_SOURCE_CHECKED');
const RESERVED_INPUT_KEYS = new Set(['prototype', ...Object.getOwnPropertyNames(Object.prototype)]);
export interface AuthHttpRequest {
  url: string;
  socket: { remoteAddress?: string };
  body?: unknown;
  [SOURCE_CHECKED]?: true;
}

@Injectable()
export class RegistrationGuard implements CanActivate {
  constructor(@Inject(AUTH_CONFIG) private readonly config: AuthConfig, private readonly rates: AuthRateLimiter) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthHttpRequest>();
    await this.checkRequest(request);
    // class-transformer 会跳过原型相关键；先拒绝它们，保持“未知字段拒绝”的 API 契约。
    const body = request.body;
    if (typeof body === 'object' && body !== null) {
      const forbidden = Object.keys(body).filter((name) => RESERVED_INPUT_KEYS.has(name));
      if (forbidden.length) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: '请求参数校验失败',
        details: forbidden.map((path) => ({ path, constraints: ['whitelistValidation'] })) });
    }
    return true;
  }
  async checkRequest(request: AuthHttpRequest, allowDisabledDelivery = false): Promise<boolean> {
    if (request[SOURCE_CHECKED]) return true;
    if (this.config.mode === 'disabled' && !allowDisabledDelivery) throw unavailable();
    let ip = request.socket.remoteAddress;
    if (ip?.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
    if (!ip || !isIP(ip)) throw unavailable();
    // 未配置可信代理链，始终只信 socket 来源，不采信客户端 X-Forwarded-For。
    await this.rates.source(ip);
    request[SOURCE_CHECKED] = true;
    return true;
  }
}

@Controller('auth')
@UseGuards(RegistrationGuard)
export class RegistrationController {
  constructor(private readonly registration: RegistrationService) {}

  @Post('registration-challenges')
  @Public()
  @HttpCode(202)
  issue(@Body() body: RegistrationDto, @Headers('idempotency-key') key: unknown) {
    return this.registration.issue(body, requestKey(key));
  }

  @Post('register')
  @Public()
  @HttpCode(201)
  register(@Body() body: ConfirmRegistrationDto, @Headers('idempotency-key') key: unknown) {
    return this.registration.register(body, requestKey(key));
  }
}
