import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuthProblem, AUTH_CLOCK, type AuthClock } from './auth-error.js';
import { sha256 } from './auth-config.js';
import { AuthRequests, publicResult, type AuthOutcome } from './auth-requests.js';
import { AuthStore } from './auth-store.js';
import { PasswordHasher } from './password-hasher.js';
import { validPassword } from './password-policy.js';
import { SecurityNotification } from './security-notification.js';
import { SessionService, type Identity } from './session.service.js';

@Injectable()
export class PasswordChangeService {
  constructor(private readonly store: AuthStore, private readonly requests: AuthRequests,
    private readonly sessions: SessionService, private readonly hasher: PasswordHasher, private readonly notifications: SecurityNotification,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock) {}

  async change(identity: Identity, oldPassword: string, newPassword: string, key: string) {
    const prepared = await this.store.transaction(async (tx) => {
      const claim = await this.requests.claim(tx, key, 'change_password',
        [identity.userId, oldPassword, newPassword], this.clock());
      if ('replay' in claim) return claim;
      await this.sessions.authorizeWrite(tx, identity);
      const user = await tx.user.findUniqueOrThrow({ where: { id: identity.userId } });
      if (!validPassword(newPassword, user.account)) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: '请求参数校验失败' });
      await tx.authRequest.update({ where: { id: claim.owned.row.id }, data: { userId: identity.userId } });
      return { ...claim, user };
    });
    if ('replay' in prepared) return publicResult(prepared.replay);
    const matches = await this.hasher.verify(oldPassword, prepared.user.passwordHash);
    if (!matches) {
      const failure: AuthOutcome = { status: 401, problem: 'AUTHENTICATION_FAILED' };
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.requests.finish(tx, prepared.owned, failure, identity.userId);
      });
      return publicResult(failure);
    }
    const hash = await this.hasher.hash(newPassword);
    return publicResult(await this.store.transaction(async (tx) => {
      await this.requests.lock(tx, prepared.owned);
      await this.sessions.authorizeWrite(tx, identity);
      const current = await tx.user.findUniqueOrThrow({ where: { id: identity.userId } });
      if (!current.enabled || current.securityVersion !== prepared.user.securityVersion ||
        current.passwordHash !== prepared.user.passwordHash) throw new AuthProblem('AUTHENTICATION_FAILED');
      const now = this.clock();
      await tx.user.update({ where: { id: identity.userId }, data: {
        passwordHash: hash, securityVersion: { increment: 1 },
      } });
      await tx.authSession.updateMany({ where: { userId: identity.userId, revokedAt: null }, data: { revokedAt: now } });
      await tx.authChallenge.updateMany({ where: { userId: identity.userId, purpose: 'password_reset',
        state: { in: ['pending', 'active'] } }, data: { state: 'superseded' } });
      const result: AuthOutcome = { status: 200, data: { changed: true } };
      await this.requests.finish(tx, prepared.owned, result, identity.userId);
      await this.notifications.enqueue(tx, prepared.owned.row.id, 'change_password');
      return result;
    }));
  }

  async receipt(identity: Identity, key: string) {
    return this.store.transaction(async (tx) => {
      const row = await tx.authRequest.findUnique({ where: { keyHash: sha256(key) } });
      if (!row || row.userId !== identity.userId || row.operation !== 'change_password' ||
        row.expiresAt.getTime() <= this.clock().getTime()) throw new NotFoundException();
      if (row.state === 'pending' && row.leaseUntil > this.clock()) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
      if (row.state !== 'succeeded') throw new NotFoundException();
      return { changed: true };
    });
  }
}
