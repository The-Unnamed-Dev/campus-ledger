import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { PhoneAuthChallenge, User } from '../generated/prisma/client.js';
import { createPresetCategories } from '../categories/preset-categories.js';
import { AuthKeys, equalDigest, sha256 } from './auth-config.js';
import { AUTH_CLOCK, AuthProblem, unavailable, type AuthClock } from './auth-error.js';
import { authId, AuthRateLimiter } from './auth-rate-limiter.js';
import { AuthRequests, publicResult, type AuthOperation, type AuthOutcome, type OwnedRequest } from './auth-requests.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from './auth-store.js';
import { PasswordHasher } from './password-hasher.js';
import { passwordProblem } from './password-policy.js';
import { SessionService, type Identity } from './session.service.js';
import { normalizeMainlandPhone } from './phone-auth.dto.js';
import type {
  PhoneRegistrationDto, ConfirmPhoneRegistrationDto, PhoneResetDto, ConfirmPhoneResetDto,
  PhoneChangeDto, ConfirmPhoneChangeDto, PhoneBindingDto, ConfirmPhoneBindingDto,
  PhoneRebindOldDto, PhoneRebindNewDto, ConfirmPhoneRebindDto,
} from './phone-auth.dto.js';
import type { PhoneVerificationDelivery, PhoneVerificationPurpose } from './pnvs-delivery.js';

export const PHONE_DELIVERY = Symbol('PHONE_DELIVERY');
// 新版找回发码的反馈模式标记。存进回执 result 而非指纹，旧版本读回执时会忽略该字段。
export const RESET_FEEDBACK = 'binding-v1';
const CODE_TTL = 300_000;
const ACTIVATION_TTL = 10_000;
const MAX_DELIVERIES = 16;
const invalid: AuthOutcome = { status: 400, problem: 'CHALLENGE_INVALID' };
const unavailableResult: AuthOutcome = { status: 503, problem: 'SERVICE_UNAVAILABLE' };
const wrongPassword: AuthOutcome = { status: 409, problem: 'CURRENT_PASSWORD_INVALID' };
const cannotBind: AuthOutcome = { status: 409, problem: 'PHONE_BINDING_UNAVAILABLE' };
const notBound: AuthOutcome = { status: 409, problem: 'PHONE_BINDING_REQUIRED' };
const registrationConflict: AuthOutcome = { status: 409, problem: 'REGISTRATION_UNAVAILABLE' };
const protectedReceipts = {
  phone_change: { changed: true },
  phone_bind: { bound: true },
  phone_rebind: { rebound: true },
} as const;

interface ChallengeScope {
  purpose: PhoneVerificationPurpose;
  account: string;
  phone: string;
  userId?: string;
  sessionId?: string;
  securityVersion?: number;
  newPhone?: string;
  parentId?: string;
}

interface PendingChallenge {
  id: string;
  code: string;
  scope: ChallengeScope;
  publicOutcome?: AuthOutcome;
  variant?: string;
}

type ProtectedPurpose = 'password-change' | 'binding' | 'rebind-old' | 'rebind-new';
interface ProtectedInput {
  oldPassword: string;
  phone?: string;
  newPhone?: string;
  challengeId?: string;
  code?: string;
  oldChallengeId?: string;
  oldCode?: string;
  newChallengeId?: string;
  newCode?: string;
  newPassword?: string;
}

@Injectable()
export class PhoneAuthService {
  private readonly logger = new Logger(PhoneAuthService.name);
  private deliveries = 0;

  constructor(
    private readonly store: AuthStore,
    private readonly keys: AuthKeys,
    private readonly rates: AuthRateLimiter,
    private readonly requests: AuthRequests,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    @Inject(PHONE_DELIVERY) private readonly delivery: PhoneVerificationDelivery,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
  ) {}

  private get enabled(): boolean {
    return this.keys.config.phoneMode === 'test' || this.keys.config.phoneMode === 'aliyun';
  }

  private reserveDelivery(): () => void {
    if (!this.enabled || this.deliveries >= MAX_DELIVERIES) throw unavailable();
    this.deliveries += 1;
    return () => { this.deliveries -= 1; };
  }

  private deadline(now: Date): Date {
    return new Date(now.getTime() + CODE_TTL);
  }

  private accepted(id: string, expiresAt: Date): AuthOutcome {
    return { status: 202, data: { challengeId: id, expiresAt: expiresAt.toISOString(), retryAfterSeconds: 60 } };
  }

  private digest(scope: ChallengeScope, id: string, keyId: string, code: string): string {
    return this.keys.digest(keyId, 'challenge', ['phone-v1', scope.purpose, id, scope.account, scope.phone,
      scope.userId ?? null, scope.sessionId ?? null, scope.securityVersion ?? null, scope.newPhone ?? null,
      scope.parentId ?? null, code]);
  }

  private async makeChallenge(tx: AuthTransaction, scope: ChallengeScope, now: Date, id = authId()): Promise<PendingChallenge> {
    const code = randomInt(1_000_000).toString().padStart(6, '0');
    const keyId = this.keys.config.activeKeyId;
    await tx.phoneAuthChallenge.create({ data: { ...scope, id, keyId,
      secretDigest: this.digest(scope, id, keyId, code), expiresAt: this.deadline(now),
      activationDeadline: new Date(now.getTime() + ACTIVATION_TTL) } });
    return { id, code, scope };
  }

  private async lockPhones(tx: AuthTransaction, phones: string[]): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    for (const phone of [...new Set(phones)].sort()) result.set(phone, await this.rates.lockTarget(tx, 'phone', phone));
    return result;
  }

  private async getBinding(tx: AuthTransaction, userId: string): Promise<string | undefined> {
    const binding = await tx.phoneAuthBinding.findUnique({ where: { userId } });
    if (binding) return binding.phone;
    const historic = await tx.userContact.findUnique({ where: { userId_type: { userId, type: 'phone' } } });
    return normalizeMainlandPhone(historic?.contact);
  }

  private async lockUserByAccount(tx: AuthTransaction, account: string) {
    await tx.$queryRaw`SELECT id FROM users WHERE account = ${account} FOR UPDATE`;
    return tx.user.findUnique({ where: { account } });
  }

  private async canBind(tx: AuthTransaction, phone: string, userId?: string): Promise<boolean> {
    const binding = await tx.phoneAuthBinding.findUnique({ where: { phone } });
    const historic = await tx.userContact.findUnique({ where: { type_contact: { type: 'phone', contact: phone } } });
    return (!binding || binding.userId === userId) && (!historic || historic.userId === userId);
  }

  private async issueDelivery(owned: OwnedRequest, pending: PendingChallenge): Promise<AuthOutcome> {
    const { id, code, scope } = pending;
    let sent = false;
    try {
      await this.delivery.deliver({ challengeId: id, phone: scope.phone, purpose: scope.purpose, code }, AbortSignal.timeout(5000));
      sent = true;
    } catch {
      this.logger.warn('手机号验证码投递未确认');
    }
    return this.store.transaction(async (tx) => {
      await this.requests.lock(tx, owned);
      let current = true;
      if (scope.userId) {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${scope.userId} FOR UPDATE`;
        if (scope.sessionId) {
          try { await this.sessions.authorizeWrite(tx, { userId: scope.userId, sessionId: scope.sessionId }); }
          catch (error) {
            if (!(error instanceof AuthProblem) || error.code !== 'AUTHENTICATION_FAILED') throw error;
            current = false;
          }
        }
        const user = await tx.user.findUnique({ where: { id: scope.userId } });
        current = current && user?.enabled === true && user.securityVersion === scope.securityVersion;
      }
      await this.lockPhones(tx, [scope.phone]);
      const row = await tx.phoneAuthChallenge.findUniqueOrThrow({ where: { id } });
      const now = this.clock();
      const active = sent && current && row.state === 'pending' && row.activationDeadline > now;
      if (active) {
        await tx.phoneAuthChallenge.updateMany({ where: { id: { not: id }, phone: scope.phone,
          purpose: scope.purpose, state: 'active' }, data: { state: 'superseded' } });
        await tx.phoneAuthChallenge.update({ where: { id }, data: { state: 'active' } });
      } else await tx.phoneAuthChallenge.updateMany({ where: { id, state: 'pending' }, data: { state: 'failed' } });
      const result = pending.publicOutcome ?? (active ? this.accepted(id, row.expiresAt) : unavailableResult);
      await this.requests.finish(tx, owned, result, scope.sessionId ? scope.userId : undefined, pending.variant);
      return result;
    });
  }

  async issueRegistration(input: PhoneRegistrationDto, key: string) {
    const release = this.reserveDelivery();
    try {
      const prepared = await this.store.transaction(async (tx) => {
        const now = this.clock();
        const claim = await this.requests.claim(tx, key, 'issue_phone_register', [input.account, input.phone, input.password], now);
        if ('replay' in claim) return claim;
        const targets = await this.lockPhones(tx, [input.phone]);
        await this.rates.send(tx, targets.get(input.phone)!, now);
        const pending = await this.makeChallenge(tx, { purpose: 'registration', account: input.account, phone: input.phone }, now);
        await tx.authRequest.update({ where: { id: claim.owned.row.id }, data: { challengeId: pending.id } });
        return { ...claim, pending };
      });
      return publicResult('replay' in prepared ? prepared.replay : await this.issueDelivery(prepared.owned, prepared.pending));
    } finally { release(); }
  }

  // 不匹配按兼容回执落库：state=succeeded + 同形假挑战，旧版本读成统一受理的 202，
  // 新版据 resultCode 还原 400。假挑战不写入挑战表，确认时按统一失败语义处理。
  private mismatchReceipt(now: Date): AuthOutcome {
    const id = authId();
    return { status: 400, problem: 'PHONE_RESET_MISMATCH', compatReceipt: true,
      data: { challengeId: id, expiresAt: this.deadline(now).toISOString(), retryAfterSeconds: 60 } };
  }

  async issueReset(input: PhoneResetDto, key: string, reportMismatch: boolean) {
    const release = this.reserveDelivery();
    const variant = reportMismatch ? RESET_FEEDBACK : undefined;
    let scheduled = false;
    try {
      const accepted = await this.store.transaction(async (tx) => {
        const now = this.clock();
        const claim = await this.requests.claim(tx, key, 'issue_phone_reset', [input.account, input.phone], now, variant);
        if ('replay' in claim) return claim;
        const account = await this.rates.lockAccount(tx, input.account);
        await this.rates.send(tx, account, now);
        const user = reportMismatch ? await this.lockUserByAccount(tx, input.account) : null;
        const targets = await this.lockPhones(tx, [input.phone]);
        await this.rates.send(tx, targets.get(input.phone)!, now);
        if (reportMismatch && (!user?.enabled || await this.getBinding(tx, user.id) !== input.phone)) {
          const mismatch = this.mismatchReceipt(now);
          await this.requests.finish(tx, claim.owned, mismatch, undefined, variant);
          return { replay: mismatch };
        }
        const id = authId();
        const response = this.accepted(id, this.deadline(now));
        await tx.authRequest.update({ where: { id: claim.owned.row.id }, data: { challengeId: id,
          result: variant === undefined ? response.data! : { ...response.data!, variant } } });
        return { ...claim, id, now, response };
      });
      if ('replay' in accepted) return publicResult(accepted.replay);
      setImmediate(() => {
        void this.prepareResetDelivery(input, accepted.owned, accepted.id, accepted.now, accepted.response, variant)
          .catch(() => this.logger.warn('手机号找回投递状态未确认'))
          .finally(release);
      });
      scheduled = true;
      return publicResult(accepted.response);
    } finally {
      if (!scheduled) release();
    }
  }

  private async prepareResetDelivery(input: PhoneResetDto, owned: OwnedRequest, id: string, created: Date,
    response: AuthOutcome, variant?: string) {
    const prepared = await this.store.transaction(async (tx) => {
      const receipt = await this.requests.lock(tx, owned);
      if (receipt.leaseUntil <= this.clock()) return null;
      const user = await this.lockUserByAccount(tx, input.account);
      if (!user?.enabled || await this.getBinding(tx, user.id) !== input.phone) {
        await this.requests.finish(tx, owned, response, undefined, variant);
        return null;
      }
      const scope: ChallengeScope = { purpose: 'password-reset', ...input, userId: user.id, securityVersion: user.securityVersion };
      await this.lockPhones(tx, [input.phone]);
      const pending = await this.makeChallenge(tx, scope, created, id);
      return { ...pending, publicOutcome: response, variant };
    });
    if (prepared) await this.issueDelivery(owned, prepared);
  }

  private async checkChallenge(tx: AuthTransaction, id: string, scope: ChallengeScope, code: string, now: Date) {
    await tx.$queryRaw`SELECT id FROM phone_auth_challenges WHERE id = ${id} FOR UPDATE`;
    const row = await tx.phoneAuthChallenge.findUnique({ where: { id } });
    if (!row || row.state !== 'active' || row.failedAttempts >= 5 || row.expiresAt <= now ||
      row.purpose !== scope.purpose || row.account !== scope.account || row.phone !== scope.phone ||
      row.userId !== (scope.userId ?? null) || row.sessionId !== (scope.sessionId ?? null) ||
      row.securityVersion !== (scope.securityVersion ?? null) || row.newPhone !== (scope.newPhone ?? null) ||
      row.parentId !== (scope.parentId ?? null)) return null;
    if (equalDigest(row.secretDigest, this.digest(scope, id, row.keyId, code))) return row;
    const failures = row.failedAttempts + 1;
    await tx.phoneAuthChallenge.update({ where: { id }, data: {
      failedAttempts: failures, ...(failures >= 5 ? { state: 'locked' as const } : {}),
    } });
    return null;
  }

  private async consume(tx: AuthTransaction, row: PhoneAuthChallenge, now: Date) {
    await tx.phoneAuthChallenge.update({ where: { id: row.id }, data: { consumedAt: now, state: 'consumed' } });
  }

  private async securityUpdate(tx: AuthTransaction, id: string, now: Date, passwordHash?: string) {
    await tx.user.update({ where: { id }, data: { securityVersion: { increment: 1 }, ...(passwordHash ? { passwordHash } : {}) } });
    await tx.authSession.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: now } });
    await tx.phoneAuthChallenge.updateMany({ where: { userId: id, state: { in: ['pending', 'active'] } }, data: { state: 'superseded' } });
    await tx.authChallenge.updateMany({ where: { userId: id, purpose: 'password_reset', state: { in: ['pending', 'active'] } },
      data: { state: 'superseded' } });
  }

  private async publicConfirm(input: ConfirmPhoneRegistrationDto | ConfirmPhoneResetDto, key: string) {
    if (!this.enabled) throw unavailable();
    const register = 'password' in input;
    const operation = register ? 'phone_register' : 'phone_reset';
    const password = register ? input.password : input.newPassword;
    const semantic = [input.account, input.phone, input.challengeId, input.code, password];
    const prepared = await this.store.transaction(async (tx) =>
      this.requests.claim(tx, key, operation, semantic, this.clock()));
    if ('replay' in prepared) return publicResult(prepared.replay);
    let hash: string;
    try { hash = await this.hasher.hash(password); }
    catch { return publicResult(await this.finishFailure(prepared.owned, unavailableResult)); }
    try {
      const result = await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, prepared.owned);
        const now = this.clock();
        let user: User | null = register ? null : await this.lockUserByAccount(tx, input.account);
        const targets = await this.lockPhones(tx, [input.phone]);
        await this.rates.verify(tx, targets.get(input.phone)!, now);
        const fail = async (outcome: AuthOutcome): Promise<AuthOutcome> => {
          await this.requests.finish(tx, prepared.owned, outcome);
          return outcome;
        };
        let scope: ChallengeScope = { purpose: 'registration', account: input.account, phone: input.phone };
        if (!register) {
          if (!user?.enabled || await this.getBinding(tx, user.id) !== input.phone) return fail(invalid);
          scope = { ...scope, purpose: 'password-reset', userId: user.id, securityVersion: user.securityVersion };
        }
        const challenge = await this.checkChallenge(tx, input.challengeId, scope, input.code, now);
        if (!challenge) return fail(invalid);
        if (register) {
          if (!await this.canBind(tx, input.phone)) return fail(registrationConflict);
          user = await tx.user.create({ data: { id: authId(), account: input.account, passwordHash: hash } });
          await tx.phoneAuthBinding.create({ data: { userId: user.id, phone: input.phone, verifiedAt: now } });
          await createPresetCategories(tx, user.id, now);
          await tx.phoneAuthChallenge.update({ where: { id: challenge.id }, data: { userId: user.id } });
        }
        await this.consume(tx, challenge, now);
        if (!register) await this.securityUpdate(tx, user!.id, now, hash);
        const success = register ? { status: 201, data: { registered: true } } : { status: 200, data: { reset: true } };
        await this.requests.finish(tx, prepared.owned, success, user!.id);
        return success;
      });
      return publicResult(result);
    } catch (error) {
      if (!register || !(error instanceof AuthDatabaseFailure) || !error.duplicate) throw error;
      return publicResult(await this.finishFailure(prepared.owned, registrationConflict));
    }
  }

  register(input: ConfirmPhoneRegistrationDto, key: string) { return this.publicConfirm(input, key); }
  reset(input: ConfirmPhoneResetDto, key: string) { return this.publicConfirm(input, key); }

  private async finishFailure(owned: OwnedRequest, result: AuthOutcome, userId?: string) {
    await this.store.transaction(async (tx) => {
      await this.requests.lock(tx, owned);
      await tx.authRateEvent.deleteMany({ where: { id: owned.row.id, kind: 'change_pending' } });
      await this.requests.finish(tx, owned, result, userId);
    });
    return result;
  }

  private async prepareProtected(identity: Identity, input: ProtectedInput, key: string, operation: AuthOperation) {
    if (!this.enabled) throw unavailable();
    return this.store.transaction(async (tx) => {
      const semantic = [identity.userId, identity.sessionId, input.oldPassword, input.phone, input.newPhone,
        input.challengeId, input.code, input.oldChallengeId, input.oldCode, input.newChallengeId, input.newCode, input.newPassword];
      const now = this.clock();
      const claim = await this.requests.claim(tx, key, operation, semantic, now);
      await this.sessions.authorizeWrite(tx, identity);
      if ('replay' in claim) return claim;
      const user = await tx.user.findUniqueOrThrow({ where: { id: identity.userId } });
      if (input.newPassword !== undefined) {
        const problem = passwordProblem(input.newPassword, user.account);
        if (problem) {
          throw new AuthProblem('VALIDATION_ERROR', undefined, 'newPassword', problem);
        }
      }
      const account = await this.rates.lockAccount(tx, user.account);
      await this.rates.reserveChange(tx, account, now, claim.owned.row.id);
      await tx.authRequest.update({ where: { id: claim.owned.row.id }, data: { userId: user.id } });
      return { ...claim, user };
    });
  }

  private async verifyCurrentPassword(owned: OwnedRequest, user: User, password: string): Promise<boolean> {
    let matches: boolean;
    try { matches = await this.hasher.verify(password, user.passwordHash); }
    catch {
      await this.finishFailure(owned, unavailableResult, user.id);
      throw unavailable();
    }
    if (matches) return true;
    await this.store.transaction(async (tx) => {
      await this.requests.lock(tx, owned);
      const result = await tx.authRateEvent.updateMany({ where: { id: owned.row.id, kind: 'change_pending' },
        data: { kind: 'change_fail' } });
      if (result.count !== 1) throw unavailable();
      await this.requests.finish(tx, owned, wrongPassword, user.id);
    });
    return false;
  }

  private async protectedScope(tx: AuthTransaction, identity: Identity, user: User, input: ProtectedInput,
    purpose: ProtectedPurpose) {
    await this.sessions.authorizeWrite(tx, identity);
    const current = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
    if (current.securityVersion !== user.securityVersion || current.passwordHash !== user.passwordHash)
      throw new AuthProblem('AUTHENTICATION_FAILED');
    const bound = await this.getBinding(tx, current.id);
    if (purpose === 'binding' && bound) return { error: cannotBind };
    if (purpose !== 'binding' && !bound) return { error: notBound };
    if (input.newPhone === bound && input.newPhone !== undefined) return { error: cannotBind };
    const phone = purpose === 'binding' ? input.phone! : purpose === 'rebind-new' ? input.newPhone! : bound!;
    const scope: ChallengeScope = { purpose, account: user.account, phone, userId: user.id, sessionId: identity.sessionId,
      securityVersion: user.securityVersion, newPhone: input.newPhone, parentId: purpose === 'rebind-new' ? input.oldChallengeId : undefined };
    return { scope, bound };
  }

  private async issueProtected(identity: Identity, input: ProtectedInput, key: string, purpose: ProtectedPurpose, operation: AuthOperation) {
    const release = this.reserveDelivery();
    try {
      const prepared = await this.prepareProtected(identity, input, key, operation);
      if ('replay' in prepared) return publicResult(prepared.replay);
      const { owned, user } = prepared;
      if (!await this.verifyCurrentPassword(owned, user, input.oldPassword)) return publicResult(wrongPassword);
      const result = await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, owned);
        const now = this.clock();
        const binding = await this.protectedScope(tx, identity, user, input, purpose);
        const finish = async (outcome: AuthOutcome) => {
          await tx.authRateEvent.deleteMany({ where: { id: owned.row.id, kind: 'change_pending' } });
          await this.requests.finish(tx, owned, outcome, user.id);
          return { outcome };
        };
        if (binding.error) return finish(binding.error);
        const { scope, bound } = binding;
        const targets = await this.lockPhones(tx, [scope.phone, ...(input.newPhone ? [input.newPhone] : []), ...(bound ? [bound] : [])]);
        if ((purpose === 'binding' || purpose.startsWith('rebind')) &&
          !await this.canBind(tx, input.newPhone ?? scope.phone, user.id)) return finish(cannotBind);
        if (purpose === 'rebind-new') {
          await this.rates.verify(tx, targets.get(bound!)!, now);
          const old = await this.checkChallenge(tx, input.oldChallengeId!, { ...scope, purpose: 'rebind-old',
            phone: bound!, parentId: undefined }, input.oldCode!, now);
          if (!old) return finish(invalid);
          await this.consume(tx, old, now);
        }
        await this.rates.send(tx, targets.get(scope.phone)!, now);
        const pending = await this.makeChallenge(tx, scope, now);
        await tx.authRequest.update({ where: { id: owned.row.id }, data: { challengeId: pending.id } });
        await tx.authRateEvent.deleteMany({ where: { id: owned.row.id, kind: 'change_pending' } });
        return { pending };
      });
      return publicResult('pending' in result ? await this.issueDelivery(owned, result.pending) : result.outcome);
    } finally { release(); }
  }

  issueChange(identity: Identity, input: PhoneChangeDto, key: string) {
    return this.issueProtected(identity, input, key, 'password-change', 'issue_phone_change');
  }
  issueBinding(identity: Identity, input: PhoneBindingDto, key: string) {
    return this.issueProtected(identity, input, key, 'binding', 'issue_phone_bind');
  }
  issueRebindOld(identity: Identity, input: PhoneRebindOldDto, key: string) {
    return this.issueProtected(identity, input, key, 'rebind-old', 'issue_phone_rebind_old');
  }
  issueRebindNew(identity: Identity, input: PhoneRebindNewDto, key: string) {
    return this.issueProtected(identity, input, key, 'rebind-new', 'issue_phone_rebind_new');
  }

  private async confirmProtected(identity: Identity, input: ProtectedInput, key: string,
    purpose: Exclude<ProtectedPurpose, 'rebind-old'>, operation: keyof typeof protectedReceipts) {
    const prepared = await this.prepareProtected(identity, input, key, operation);
    if ('replay' in prepared) return publicResult(prepared.replay);
    const { owned, user } = prepared;
    if (!await this.verifyCurrentPassword(owned, user, input.oldPassword)) return publicResult(wrongPassword);
    let hash: string | undefined;
    if (input.newPassword !== undefined) {
      try { hash = await this.hasher.hash(input.newPassword); }
      catch { return publicResult(await this.finishFailure(owned, unavailableResult, user.id)); }
    }
    try {
      const result = await this.store.transaction(async (tx) => {
        await this.requests.lock(tx, owned);
        const now = this.clock();
        const binding = await this.protectedScope(tx, identity, user, input, purpose);
        const finish = async (outcome: AuthOutcome) => {
          await tx.authRateEvent.deleteMany({ where: { id: owned.row.id, kind: 'change_pending' } });
          await this.requests.finish(tx, owned, outcome, user.id);
          return outcome;
        };
        if (binding.error) return finish(binding.error);
        const { scope, bound } = binding;
        const targets = await this.lockPhones(tx, [scope.phone, ...(bound ? [bound] : [])]);
        await this.rates.verify(tx, targets.get(scope.phone)!, now);
        const challenge = await this.checkChallenge(tx, input.newChallengeId ?? input.challengeId!, scope,
          input.newCode ?? input.code!, now);
        if (!challenge) return finish(invalid);
        if (purpose === 'rebind-new') {
          const old = await tx.phoneAuthChallenge.findUnique({ where: { id: input.oldChallengeId! } });
          if (!old || old.purpose !== 'rebind-old' || old.state !== 'consumed' || old.expiresAt <= now ||
            old.phone !== bound || old.newPhone !== scope.phone || old.userId !== user.id ||
            old.sessionId !== identity.sessionId || old.securityVersion !== user.securityVersion) return finish(invalid);
        }
        if (purpose !== 'password-change') {
          if (!await this.canBind(tx, scope.phone, user.id)) return finish(cannotBind);
          await tx.phoneAuthBinding.upsert({ where: { userId: user.id }, create: { userId: user.id, phone: scope.phone, verifiedAt: now },
            update: { phone: scope.phone, verifiedAt: now } });
          if (purpose === 'rebind-new') {
            await tx.userContact.deleteMany({ where: { userId: user.id, type: 'phone', contact: bound! } });
          }
        }
        await this.consume(tx, challenge, now);
        if (purpose !== 'binding') await this.securityUpdate(tx, user.id, now, hash);
        return finish({ status: 200, data: protectedReceipts[operation] });
      });
      return publicResult(result);
    } catch (error) {
      if (purpose === 'password-change' || !(error instanceof AuthDatabaseFailure) || !error.duplicate) throw error;
      return publicResult(await this.finishFailure(owned, cannotBind, user.id));
    }
  }

  change(identity: Identity, input: ConfirmPhoneChangeDto, key: string) {
    return this.confirmProtected(identity, input, key, 'password-change', 'phone_change');
  }
  bind(identity: Identity, input: ConfirmPhoneBindingDto, key: string) {
    return this.confirmProtected(identity, input, key, 'binding', 'phone_bind');
  }
  rebind(identity: Identity, input: ConfirmPhoneRebindDto, key: string) {
    return this.confirmProtected(identity, input, key, 'rebind-new', 'phone_rebind');
  }

  async receipt(identity: Identity, key: string) {
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeRead(tx, identity);
      const row = await tx.authRequest.findUnique({ where: { keyHash: sha256(key) } });
      const now = this.clock();
      if (!row || row.userId !== identity.userId || row.expiresAt <= now || !Object.hasOwn(protectedReceipts, row.operation))
        throw new AuthProblem('NOT_FOUND');
      if (row.state === 'pending' && row.leaseUntil > now) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
      if (row.state !== 'succeeded') throw new AuthProblem('NOT_FOUND');
      return protectedReceipts[row.operation as keyof typeof protectedReceipts];
    });
  }

  async me(identity: Identity) {
    const base = await this.sessions.me(identity);
    if (!this.enabled) return base;
    return this.store.transaction(async (tx) => {
      await this.sessions.authorizeRead(tx, identity);
      const phone = await this.getBinding(tx, identity.userId);
      return { ...base, phoneBinding: { state: phone ? 'bound' : 'unbound',
        maskedPhone: phone ? `${phone.slice(3, 6)}****${phone.slice(-4)}` : null } };
    });
  }
}
