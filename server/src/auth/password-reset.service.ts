import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AuthChallenge } from '../generated/prisma/client.js';
import { AuthKeys, equalDigest } from './auth-config.js';
import { AUTH_CLOCK, AuthProblem, type AuthClock } from './auth-error.js';
import { authId, AuthRateLimiter } from './auth-rate-limiter.js';
import { AuthRequests, publicResult, type AuthOutcome, type OwnedRequest } from './auth-requests.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from './auth-store.js';
import { AUTH_DELIVERY, deliverWithinBudget, type AuthDelivery } from './delivery.js';
import { PasswordHasher } from './password-hasher.js';
import { passwordProblem } from './password-policy.js';
import { SecurityNotification } from './security-notification.js';
import { normalizeContact } from './registration.dto.js';
import type { ResetPasswordDto, ResetRequestDto } from './password-reset.dto.js';

const accepted: AuthOutcome = { status: 202, data: { accepted: true } };
const invalid: AuthOutcome = { status: 400, problem: 'CHALLENGE_INVALID' };
export const RESET_LINK = Symbol('RESET_LINK');
export function resetLinkConfig(): string | null {
  if (process.env['AUTH_RESET_LINK_READY'] !== 'true') return null;
  try {
    const raw = process.env['AUTH_RESET_LINK_URL'] ?? '';
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !url.hostname || url.pathname === '/' || url.href !== raw) return null;
    return url.href;
  } catch { return null; }
}

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);
  constructor(private readonly store: AuthStore, private readonly keys: AuthKeys,
    private readonly rates: AuthRateLimiter, private readonly requests: AuthRequests,
    private readonly hasher: PasswordHasher, private readonly notifications: SecurityNotification, @Inject(AUTH_DELIVERY) private readonly delivery: AuthDelivery,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock, @Inject(RESET_LINK) private readonly resetLink: string | null) {}

  async issue(raw: ResetRequestDto, key: string) {
    if (!this.resetLink) throw new AuthProblem('SERVICE_UNAVAILABLE');
    const input = { ...raw, contact: normalizeContact(raw.contactType, raw.contact)! };
    // The public path performs only operations shared by matching and non-matching identities.
    // Persist both the request and the send budget before acknowledging it.
    const claim = await this.store.transaction(async (tx) => {
      await tx.user.findFirst({ select: { id: true } });
      await tx.userContact.findFirst({ select: { id: true } });
      await tx.authChallenge.findFirst({ select: { id: true } });
      const now = this.clock();
      const result = await this.requests.claim(tx, key, 'issue_reset',
        [input.account, input.contactType, input.contact], now);
      if ('replay' in result) return result;
      const buckets = await this.rates.lockTarget(tx, input.contactType, input.contact);
      if (result.owned.fresh) await this.rates.send(tx, buckets, now);
      return result;
    });
    if ('owned' in claim) {
      // Never await account-dependent work on the public path. The persisted owner/lease
      // prevents a late worker or replay from reactivating or delivering a second secret.
      setImmediate(() => {
        void this.deliverReset(input, claim.owned).catch(() => this.recordBackgroundFailure(claim.owned));
      });
    }
    return 'replay' in claim ? publicResult(claim.replay) : publicResult(accepted);
  }

  private async recordBackgroundFailure(owned: OwnedRequest): Promise<void> {
    // Never emit a driver exception, identity, destination, secret, or link.
    this.logger.warn('找回后台处理未确认；使用原请求核对，必要时按间隔重新申请');
    try {
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, owned);
        await this.requests.finish(tx, owned, accepted);
        await tx.authRequest.update({ where: { id: owned.row.id },
          data: { result: { accepted: true, deliveryState: 'background_failure' } } });
      });
    } catch { /* No secret is persisted; a stale pending receipt never redelivers. */ }
  }

  private async deliverReset(input: ResetRequestDto, owned: OwnedRequest): Promise<void> {
    const id = authId(), secret = randomBytes(32).toString('base64url');
    let prepared;
    try {
      prepared = await this.store.transaction(async (tx) => {
        const row = await tx.authRequest.findUniqueOrThrow({ where: { id: owned.row.id } });
        const now = this.clock();
        if (row.state !== 'pending' || row.ownerToken !== owned.owner || row.leaseUntil <= now) {
          await this.requests.lock(tx, owned);
          await this.requests.finish(tx, owned, accepted);
          return null;
        }
        await this.rates.lockResetActivation(tx, input.contactType, input.contact);
        const user = await tx.user.findUnique({ where: { account: input.account },
          include: { contacts: { where: { type: input.contactType, contact: input.contact } } } });
        if (!user?.enabled || user.contacts.length !== 1) {
          await this.requests.lock(tx, owned);
          await this.requests.finish(tx, owned, accepted);
          return null;
        }
        await tx.$queryRawUnsafe('SELECT id FROM users WHERE id = ? FOR UPDATE', user.id);
        const current = await tx.user.findUnique({ where: { id: user.id },
          include: { contacts: { where: { type: input.contactType, contact: input.contact } } } });
        if (!current?.enabled || current.account !== input.account || current.contacts.length !== 1) {
          await this.requests.lock(tx, owned);
          await this.requests.finish(tx, owned, accepted);
          return null;
        }
        const keyId = this.keys.config.activeKeyId;
        await tx.authChallenge.create({ data: {
          id, purpose: 'password_reset', account: input.account, contactType: input.contactType,
          contact: input.contact, keyId, userId: user.id,
          secretDigest: this.keys.digest(keyId, 'challenge', ['password_reset', id, input.account, input.contactType, input.contact, secret]),
          createdAt: now, expiresAt: new Date(now.getTime() + 900000), activationDeadline: new Date(now.getTime() + 10000),
        } });
        const currentRequest = await this.requests.lock(tx, owned);
        if (currentRequest.leaseUntil <= this.clock()) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
        await tx.authRequest.update({ where: { id: owned.row.id }, data: { challengeId: id } });
        return { userId: user.id, securityVersion: current.securityVersion };
      });
    } catch (error) {
      this.logger.warn('找回后台阶段=准备，事务未确认');
      if (!(error instanceof AuthDatabaseFailure) || !error.recoverableStorage) throw error;
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, owned);
        await this.requests.finish(tx, owned, accepted);
        await tx.authRequest.update({ where: { id: owned.row.id },
          data: { result: { accepted: true, deliveryState: 'storage_failure' } } });
      });
      return;
    }
    if (!prepared) return;
    let delivered = true;
    try {
      await deliverWithinBudget(this.delivery, { challengeId: id, contactType: input.contactType, contact: input.contact,
        code: '', resetLink: this.resetLink! + '#challenge=' + id + '&secret=' + secret });
    } catch {
      delivered = false;
      this.logger.warn('找回后台阶段=投递，未确认送达');
    }
    try {
      await this.store.transaction(async (tx) => {
        const row = await tx.authRequest.findUniqueOrThrow({ where: { id: owned.row.id } });
        await this.rates.lockResetActivation(tx, input.contactType, input.contact);
        await tx.$queryRawUnsafe('SELECT id FROM users WHERE id = ? FOR UPDATE', prepared.userId);
        const user = await tx.user.findUnique({ where: { id: prepared.userId },
          include: { contacts: { where: { type: input.contactType, contact: input.contact } } } });
        const challenge = await tx.authChallenge.findUniqueOrThrow({ where: { id } });
        const valid = delivered && row.leaseUntil > this.clock() && challenge.state === 'pending' &&
          challenge.activationDeadline > this.clock() && user?.enabled && user.securityVersion === prepared.securityVersion &&
          user.account === input.account && user.contacts.length === 1;
        if (valid) {
          await tx.authChallenge.updateMany({ where: { purpose: 'password_reset', contactType: input.contactType,
            contact: input.contact, state: 'active', id: { not: id } }, data: { state: 'superseded' } });
          await tx.authChallenge.update({ where: { id }, data: { state: 'active' } });
        } else await tx.authChallenge.updateMany({ where: { id, state: 'pending' }, data: { state: 'failed' } });
        const currentRequest = await this.requests.lock(tx, owned);
        if (valid && (currentRequest.leaseUntil <= this.clock() || challenge.activationDeadline <= this.clock()))
          throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
        await this.requests.finish(tx, owned, accepted);
      });
    } catch (error) {
      this.logger.warn('找回后台阶段=启用，事务未确认');
      if (error instanceof AuthDatabaseFailure && error.recoverableStorage) {
        try {
          await this.store.transaction(async (tx) => {
            await tx.authChallenge.updateMany({ where: { id, state: 'pending' }, data: { state: 'failed' } });
            await this.requests.lock(tx, owned);
            await this.requests.finish(tx, owned, accepted);
          });
        } catch (cleanupError) {
          if (cleanupError instanceof AuthDatabaseFailure && cleanupError.recoverableStorage) {
            try {
              await this.store.transaction(async (tx) => {
                await this.requests.lock(tx, owned);
                await this.requests.finish(tx, owned, accepted);
                await tx.authRequest.update({ where: { id: owned.row.id },
                  data: { result: { accepted: true, deliveryState: 'activation_storage_failure' } } });
              });
            } catch (receiptError) {
              if (!(receiptError instanceof AuthProblem) || receiptError.code !== 'REQUEST_IN_PROGRESS') throw receiptError;
            }
          } else if (!(cleanupError instanceof AuthProblem) || cleanupError.code !== 'REQUEST_IN_PROGRESS') throw cleanupError;
        }
      } else if (!(error instanceof AuthProblem) || error.code !== 'REQUEST_IN_PROGRESS') throw error;
    }
  }

  private usable(c: AuthChallenge | null, input: ResetPasswordDto, now: Date): boolean {
    return c !== null && c.purpose === 'password_reset' && c.state === 'active' &&
      c.userId !== null && c.failedAttempts < 5 && c.expiresAt > now &&
      equalDigest(c.secretDigest, this.keys.digest(c.keyId, 'challenge',
        ['password_reset', c.id, c.account, c.contactType, c.contact, input.secret]));
  }

  private async lockChallenge(tx: AuthTransaction, id: string) {
    await tx.$queryRawUnsafe('SELECT id FROM auth_challenges WHERE id = ? FOR UPDATE', id);
    return tx.authChallenge.findUnique({ where: { id } });
  }

  async reset(input: ResetPasswordDto, key: string) {
    if (!this.resetLink) throw new AuthProblem('SERVICE_UNAVAILABLE');
    const prepared = await this.store.transaction(async (tx) => {
      const claim = await this.requests.claim(tx, key, 'reset_password',
        [input.challengeId, input.secret, input.password], this.clock());
      if ('replay' in claim) return claim;
      const initial = await tx.authChallenge.findUnique({ where: { id: input.challengeId } });
      if (!initial || !initial.userId || initial.purpose !== 'password_reset') {
        await this.requests.finish(tx, claim.owned, invalid); return { replay: invalid };
      }
      const buckets = await this.rates.lockTarget(tx, initial.contactType, initial.contact);
      if (claim.owned.fresh) await this.rates.verify(tx, buckets, this.clock());
      await tx.$queryRawUnsafe('SELECT id FROM users WHERE id = ? FOR UPDATE', initial.userId);
      const challenge = await this.lockChallenge(tx, initial.id);
      if (!challenge || !this.usable(challenge, input, this.clock())) {
        if (challenge?.state === 'active' && challenge.purpose === 'password_reset' &&
          challenge.expiresAt > this.clock() && challenge.failedAttempts < 5) {
          const failures = challenge.failedAttempts + 1;
          await tx.authChallenge.update({ where: { id: challenge.id }, data: {
            failedAttempts: failures, ...(failures >= 5 ? { state: 'locked' as const } : {}),
          } });
        }
        await this.requests.finish(tx, claim.owned, invalid); return { replay: invalid };
      }
      const user = await tx.user.findUnique({ where: { id: challenge.userId! } });
      const contact = await tx.userContact.findFirst({ where: { userId: challenge.userId!,
        type: challenge.contactType, contact: challenge.contact } });
      if (!user?.enabled || user.account !== challenge.account || !contact) {
        await this.requests.finish(tx, claim.owned, invalid); return { replay: invalid };
      }
      const problem = passwordProblem(input.password, user.account);
      if (problem) {
        const policy: AuthOutcome = { status: 400, problem: 'VALIDATION_ERROR',
          validation: { field: 'password', constraint: problem } };
        await this.requests.finish(tx, claim.owned, policy); return { replay: policy };
      }
      return { ...claim, challenge, version: user.securityVersion, hash: user.passwordHash };
    });
    if ('replay' in prepared) return publicResult(prepared.replay);
    const hash = await this.hasher.hash(input.password);
    const result = await this.store.transaction(async (tx) => {
      await this.requests.lock(tx, prepared.owned);
      await this.rates.lockTarget(tx, prepared.challenge.contactType, prepared.challenge.contact);
      await tx.$queryRawUnsafe('SELECT id FROM users WHERE id = ? FOR UPDATE', prepared.challenge.userId);
      const challenge = await this.lockChallenge(tx, prepared.challenge.id);
      const user = await tx.user.findUnique({ where: { id: prepared.challenge.userId! } });
      const contact = await tx.userContact.findFirst({ where: { userId: prepared.challenge.userId!,
        type: prepared.challenge.contactType, contact: prepared.challenge.contact } });
      if (!challenge || !this.usable(challenge, input, this.clock()) || !user?.enabled ||
        user.account !== challenge.account || !contact ||
        user.securityVersion !== prepared.version || user.passwordHash !== prepared.hash) {
        await this.requests.finish(tx, prepared.owned, invalid); return invalid;
      }
      const now = this.clock();
      await tx.user.update({ where: { id: user.id }, data: { passwordHash: hash, securityVersion: { increment: 1 } } });
      await tx.authChallenge.update({ where: { id: challenge.id }, data: { state: 'consumed', consumedAt: now } });
      await tx.authChallenge.updateMany({ where: { userId: user.id, purpose: 'password_reset',
        state: { in: ['pending', 'active'] }, id: { not: challenge.id } }, data: { state: 'superseded' } });
      await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
      const success: AuthOutcome = { status: 200, data: { reset: true } };
      await this.requests.finish(tx, prepared.owned, success, user.id);
      await this.notifications.enqueue(tx, prepared.owned.row.id, 'reset_password');
      return success;
    });
    return publicResult(result);
  }
}
