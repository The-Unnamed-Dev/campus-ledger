import { Inject, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { AuthChallenge, Prisma } from '../generated/prisma/client.js';
import { AuthKeys, equalDigest } from './auth-config.js';
import { AUTH_CLOCK, AuthProblem, type AuthClock } from './auth-error.js';
import { AuthRateLimiter, authId } from './auth-rate-limiter.js';
import { AuthRequests, publicResult, type AuthOutcome, type OwnedRequest } from './auth-requests.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from './auth-store.js';
import { AUTH_DELIVERY, deliverWithinBudget, type AuthDelivery } from './delivery.js';
import { PasswordHasher } from './password-hasher.js';
import { normalizeContact, type RegistrationInput, type ConfirmRegistrationDto, type DirectRegistrationInput } from './registration.dto.js';
import { createPresetCategories } from '../categories/preset-categories.js';

const invalid = (): AuthOutcome => ({ status: 400, problem: 'CHALLENGE_INVALID' });

@Injectable()
export class RegistrationService {
  constructor(private readonly store: AuthStore, private readonly keys: AuthKeys,
    private readonly rates: AuthRateLimiter, private readonly requests: AuthRequests,
    private readonly hasher: PasswordHasher, @Inject(AUTH_DELIVERY) private readonly delivery: AuthDelivery,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock) {}

  private semantic(input: RegistrationInput): readonly unknown[] {
    return [input.account, input.password, input.contactType, input.contact];
  }

  async registerDirect(raw: DirectRegistrationInput, key: string): Promise<Prisma.InputJsonObject> {
    const input = { account: raw.account, password: raw.password };
    const prepared = await this.store.transaction(async (tx) => {
      const now = this.clock();
      const claim = await this.requests.claim(tx, key, 'register_direct', [input.account, input.password], now);
      if ('replay' in claim) return claim;
      const buckets = await this.rates.lockTarget(tx, 'account', input.account);
      if (claim.owned.fresh) await this.rates.verify(tx, buckets, now);
      return claim;
    });
    if ('replay' in prepared) return publicResult(prepared.replay);
    let passwordHash: string;
    try { passwordHash = await this.hasher.hash(input.password); }
    catch {
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.requests.finish(tx, prepared.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
      });
      throw new AuthProblem('SERVICE_UNAVAILABLE');
    }
    try {
      const result = await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        const now = this.clock();
        const user = await tx.user.create({ data: { id: authId(), account: input.account, passwordHash } });
        await createPresetCategories(tx, user.id, now);
        const success: AuthOutcome = { status: 201, data: { registered: true } };
        await this.requests.finish(tx, prepared.owned, success, user.id);
        return success;
      });
      return publicResult(result);
    } catch (error) {
      if (!(error instanceof AuthDatabaseFailure) || !error.duplicate) throw error;
      const conflict: AuthOutcome = { status: 409, problem: 'REGISTRATION_UNAVAILABLE' };
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.requests.finish(tx, prepared.owned, conflict);
      });
      return publicResult(conflict);
    }
  }

  async issue(raw: RegistrationInput, key: string): Promise<Prisma.InputJsonObject> {
    const input = { ...raw, contact: normalizeContact(raw.contactType, raw.contact)! };
    const id = authId(), code = randomInt(0, 1000000).toString().padStart(6, '0');
    const prepared = await this.store.transaction(async (tx) => {
      const now = this.clock();
      const claim = await this.requests.claim(tx, key, 'issue_registration', this.semantic(input), now);
      if ('replay' in claim) return claim;
      const buckets = await this.rates.lockTarget(tx, input.contactType, input.contact);
      await this.rates.send(tx, buckets, now);
      const keyId = this.keys.config.activeKeyId;
      await tx.authChallenge.create({ data: { id, purpose: 'registration', account: input.account,
        contactType: input.contactType, contact: input.contact, keyId,
        secretDigest: this.keys.digest(keyId, 'challenge', ['registration', id, input.account, input.contactType, input.contact, code]),
        createdAt: now, expiresAt: new Date(now.getTime() + 300000), activationDeadline: new Date(now.getTime() + 10000) } });
      await tx.authRequest.update({ where: { id: claim.owned.row.id }, data: { challengeId: id } });
      return claim;
    });
    if ('replay' in prepared) return publicResult(prepared.replay);
    try { await deliverWithinBudget(this.delivery, { challengeId: id, code, contactType: input.contactType, contact: input.contact }); }
    catch {
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await tx.authChallenge.updateMany({ where: { id, state: 'pending' }, data: { state: 'failed' } });
        await this.requests.finish(tx, prepared.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
      });
      throw new AuthProblem('SERVICE_UNAVAILABLE');
    }
    return publicResult(await this.activate(prepared.owned, id, input));
  }

  private async activate(owned: OwnedRequest, id: string, input: RegistrationInput): Promise<AuthOutcome> {
    return this.store.transaction(async (tx) => {
      await this.requests.lock(tx, owned);
      await this.rates.lockTarget(tx, input.contactType, input.contact);
      const now = this.clock();
      const challenge = await tx.authChallenge.findUniqueOrThrow({ where: { id } });
      if (challenge.state !== 'pending' || challenge.activationDeadline.getTime() <= now.getTime()) {
        await tx.authChallenge.updateMany({ where: { id, state: 'pending' }, data: { state: 'failed' } });
        const result: AuthOutcome = { status: 503, problem: 'SERVICE_UNAVAILABLE' };
        await this.requests.finish(tx, owned, result);
        return result;
      }
      await tx.authChallenge.updateMany({ where: { contactType: input.contactType, contact: input.contact,
        purpose: 'registration', state: 'active', id: { not: id } }, data: { state: 'superseded' } });
      await tx.authChallenge.update({ where: { id }, data: { state: 'active' } });
      const result: AuthOutcome = { status: 202, data: {
        challengeId: id, expiresAt: challenge.expiresAt.toISOString(), retryAfterSeconds: 60,
      } };
      await this.requests.finish(tx, owned, result);
      return result;
    });
  }

  private async challenge(tx: AuthTransaction, input: ConfirmRegistrationDto): Promise<AuthChallenge | null> {
    await tx.$queryRaw`SELECT id FROM auth_challenges WHERE id = ${input.challengeId} FOR UPDATE`;
    return tx.authChallenge.findUnique({ where: { id: input.challengeId } });
  }

  private usable(challenge: AuthChallenge | null, input: ConfirmRegistrationDto, now: Date): challenge is AuthChallenge {
    return challenge !== null && challenge.state === 'active' && challenge.purpose === 'registration' &&
      challenge.account === input.account && challenge.contactType === input.contactType && challenge.contact === input.contact &&
      challenge.failedAttempts < 5 && challenge.expiresAt.getTime() > now.getTime();
  }

  private matches(challenge: AuthChallenge, input: ConfirmRegistrationDto): boolean {
    return equalDigest(challenge.secretDigest, this.keys.digest(challenge.keyId, 'challenge', [
      'registration', challenge.id, input.account, input.contactType, input.contact, input.code,
    ]));
  }

  async register(raw: ConfirmRegistrationDto, key: string): Promise<Prisma.InputJsonObject> {
    const input = { ...raw, contact: normalizeContact(raw.contactType, raw.contact)! };
    const prepared = await this.store.transaction(async (tx) => {
      const now = this.clock();
      const claim = await this.requests.claim(tx, key, 'register', [...this.semantic(input), input.challengeId, input.code], now);
      if ('replay' in claim) return claim;
      const buckets = await this.rates.lockTarget(tx, input.contactType, input.contact);
      if (claim.owned.fresh) await this.rates.verify(tx, buckets, now);
      const challenge = await this.challenge(tx, input);
      if (!this.usable(challenge, input, now)) {
        await this.requests.finish(tx, claim.owned, invalid());
        return { replay: invalid() };
      }
      if (!this.matches(challenge, input)) {
        const failures = challenge.failedAttempts + 1;
        await tx.authChallenge.update({ where: { id: challenge.id }, data: {
          failedAttempts: failures, ...(failures >= 5 ? { state: 'locked' as const } : {}),
        } });
        await this.requests.finish(tx, claim.owned, invalid());
        return { replay: invalid() };
      }
      return claim;
    });
    if ('replay' in prepared) return publicResult(prepared.replay);
    let passwordHash: string;
    try { passwordHash = await this.hasher.hash(input.password); }
    catch {
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.requests.finish(tx, prepared.owned, { status: 503, problem: 'SERVICE_UNAVAILABLE' });
      });
      throw new AuthProblem('SERVICE_UNAVAILABLE');
    }
    try {
      const result = await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.rates.lockTarget(tx, input.contactType, input.contact);
        const challenge = await this.challenge(tx, input);
        const now = this.clock();
        if (!this.usable(challenge, input, now) || !this.matches(challenge, input)) {
          await this.requests.finish(tx, prepared.owned, invalid());
          return invalid();
        }
        const user = await tx.user.create({ data: { id: authId(), account: input.account, passwordHash,
          contacts: { create: { id: authId(), type: input.contactType, contact: input.contact, verifiedAt: now } } } });
        await createPresetCategories(tx, user.id, now);
        await tx.authChallenge.update({ where: { id: challenge.id }, data: { state: 'consumed', consumedAt: now, userId: user.id } });
        const success: AuthOutcome = { status: 201, data: { registered: true } };
        await this.requests.finish(tx, prepared.owned, success, user.id);
        return success;
      });
      return publicResult(result);
    } catch (error) {
      if (!(error instanceof AuthDatabaseFailure) || !error.duplicate) throw error;
      // 唯一约束错误证明该事务未提交；其他失败可能是结果未知，绝不能伪造失败回执。
      const conflict: AuthOutcome = { status: 409, problem: 'REGISTRATION_UNAVAILABLE' };
      await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        await this.requests.finish(tx, prepared.owned, conflict);
      });
      return publicResult(conflict);
    }
  }
}
