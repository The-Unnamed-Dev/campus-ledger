import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { profileInvalid } from './profile-error.js';

const reserved = new Set(['prototype', ...Object.getOwnPropertyNames(Object.prototype)]);

@Injectable()
export class ProfileBodyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const body: unknown = context.switchToHttp().getRequest<{ body?: unknown }>().body;
    // class-transformer discards prototype-related keys before whitelist validation; reject them first.
    if (body !== null && typeof body === 'object' && Object.keys(body).some((name) => reserved.has(name))) throw profileInvalid();
    return true;
  }
}
