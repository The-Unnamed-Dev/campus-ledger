import { Body, Controller, Get, Headers, Param, Patch, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { requestKey } from '../auth/registration.dto.js';
import type { AuthenticatedRequest } from '../auth/session.guard.js';
import { UsersService } from './users.service.js';
import { ProfilePatchDto } from './profile.dto.js';
import { profileInvalid, profileUnavailable } from './profile-error.js';
import { ProfileBodyGuard } from './profile-body.guard.js';

function identity(request: AuthenticatedRequest) {
  if (!request.identity) throw profileUnavailable();
  return request.identity;
}

@Controller('users/me')
@UseGuards(ProfileBodyGuard)
export class UsersController {
  private uploads = 0;
  constructor(private readonly users: UsersService) {}

  @Get()
  get(@Req() request: AuthenticatedRequest) { return this.users.get(identity(request)); }

  @Patch()
  patch(@Req() request: AuthenticatedRequest, @Headers('idempotency-key') key: unknown, @Body() body: ProfilePatchDto) {
    return this.users.patch(identity(request), requestKey(key), body);
  }

  @Put('avatar')
  async upload(@Req() request: IncomingMessage & AuthenticatedRequest, @Headers('idempotency-key') key: unknown,
    @Headers('x-profile-version') rawVersion: unknown, @Headers('content-type') mime: unknown,
    @Res({ passthrough: true }) response: Pick<BinaryResponse, 'setHeader'>) {
    const who = identity(request), parsedKey = requestKey(key);
    if (typeof rawVersion !== 'string' || !/^\d{1,10}$/.test(rawVersion) || Number(rawVersion) > 2147483646 ||
      typeof mime !== 'string' || !['image/png', 'image/jpeg'].includes(mime)) throw profileInvalid();
    if (this.uploads >= 2) throw profileUnavailable();
    this.uploads++;
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => request.destroy(), 5000);
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += bytes.length;
        if (size > 2097152) throw profileInvalid();
        chunks.push(bytes);
      }
      if (size === 0) throw profileInvalid();
      clearTimeout(timer);
      return await this.users.upload(who, parsedKey, Number(rawVersion), Buffer.concat(chunks), mime);
    } catch (error) {
      // Send the safe error before closing an oversized body; do not buffer or keep draining an unbounded connection.
      response.setHeader('Connection', 'close');
      request.resume();
      throw error;
    } finally { clearTimeout(timer); this.uploads--; }
  }

  @Get('avatar')
  async avatar(@Req() request: AuthenticatedRequest, @Res() response: BinaryResponse) {
    this.send(response, await this.users.avatar(identity(request)));
  }

  @Get('avatar/:id')
  async avatarId(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Res() response: BinaryResponse) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw profileInvalid();
    this.send(response, await this.users.avatar(identity(request), id));
  }

  private send(response: BinaryResponse, bytes: Buffer) {
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Length', String(bytes.length));
    response.send(bytes);
  }
}

interface BinaryResponse { setHeader(name: string, value: string): void; send(value: Buffer): void }
