import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthProblem } from './auth-error.js';
import { SessionService, type Identity } from './session.service.js';

const PUBLIC = 'campus-ledger:public';
export const Public = () => SetMetadata(PUBLIC, true);
export interface AuthenticatedRequest { headers: { authorization?: string }; identity?: Identity; rawBody?: Buffer }

export function bearer(value: unknown): string {
  const match = typeof value === 'string' ? /^Bearer +([A-Za-z0-9_-]{43})$/i.exec(value) : null;
  if (!match || match[0] !== value) throw new AuthProblem('AUTHENTICATION_FAILED');
  const token = match[1]!;
  if (Buffer.from(token, 'base64url').toString('base64url') !== token) throw new AuthProblem('AUTHENTICATION_FAILED');
  return token;
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionService) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const response = context.switchToHttp().getResponse<{ setHeader(name: string, value: string): void }>();
    response.setHeader('Cache-Control', 'no-store');
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    request.identity = await this.sessions.authenticate(bearer(request.headers.authorization));
    return true;
  }
}
