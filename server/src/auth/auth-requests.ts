import { Injectable } from '@nestjs/common';
import type { AuthRequest, Prisma } from '../generated/prisma/client.js';
import { AuthKeys, equalDigest, sha256 } from './auth-config.js';
import { AUTH_PROBLEMS, AuthProblem, unavailable, type AuthProblemCode } from './auth-error.js';
import { authId, RECEIPT_MS } from './auth-rate-limiter.js';
import type { AuthTransaction } from './auth-store.js';

export interface AuthOutcome {
  status: number;
  data?: Prisma.InputJsonObject;
  problem?: AuthProblemCode;
  retryAfterSeconds?: number;
}
export interface OwnedRequest { row: AuthRequest; owner: string; fresh: boolean }
export type RequestClaim = { owned: OwnedRequest } | { replay: AuthOutcome };

@Injectable()
export class AuthRequests {
  constructor(private readonly keys: AuthKeys) {}

  async claim(tx: AuthTransaction, key: string, operation: 'issue_registration' | 'register' | 'register_direct' | 'change_password' | 'issue_reset' | 'reset_password',
    semantic: readonly unknown[], now: Date): Promise<RequestClaim> {
    const id = authId(), owner = authId(), keyHash = sha256(key);
    const keyId = this.keys.config.activeKeyId;
    const fingerprint = this.keys.digest(keyId, 'request', [operation, ...semantic]);
    const leaseUntil = new Date(now.getTime() + ((operation === 'issue_registration' || operation === 'issue_reset') ? 10000 : 30000));
    await tx.$executeRaw`INSERT INTO auth_requests
      (id, key_hash, operation, key_id, fingerprint, owner_token, lease_until, created_at, expires_at)
      VALUES (${id}, ${keyHash}, ${operation}, ${keyId}, ${fingerprint}, ${owner}, ${leaseUntil}, ${now}, ${new Date(now.getTime() + RECEIPT_MS)})
      ON DUPLICATE KEY UPDATE key_hash = key_hash`;
    const row = await tx.authRequest.findUniqueOrThrow({ where: { keyHash } });
    if (row.expiresAt.getTime() <= now.getTime()) throw new AuthProblem('CHALLENGE_INVALID');
    if (row.operation !== operation || !equalDigest(row.fingerprint,
      this.keys.digest(row.keyId, 'request', [operation, ...semantic]))) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
    if (row.state !== 'pending') return { replay: this.outcome(row) };
    if (row.ownerToken === owner) {
      // 与回执创建原子提交，并以实际回执期限延长，不能只使用更早的入口时间。
      await tx.$executeRaw`UPDATE auth_key_versions SET retain_until = GREATEST(retain_until, ${row.expiresAt})
        WHERE id = ${row.keyId} AND fingerprint = ${this.keys.keyFingerprint(row.keyId)}`;
      const version = await tx.authKeyVersion.findUniqueOrThrow({ where: { id: row.keyId } });
      if (version.fingerprint !== this.keys.keyFingerprint(row.keyId) || version.retainUntil.getTime() < row.expiresAt.getTime()) throw unavailable();
      return { owned: { row, owner, fresh: true } };
    }
    if (row.leaseUntil.getTime() > now.getTime()) {
      if (operation === 'issue_reset') return { replay: { status: 202, data: { accepted: true } } };
      throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
    }
    if (operation === 'issue_registration' || operation === 'issue_reset') {
      if (operation === 'issue_registration' && row.challengeId) await tx.authChallenge.updateMany({ where: { id: row.challengeId, state: 'pending' }, data: { state: 'failed' } });
      const replay: AuthOutcome = operation === 'issue_reset' ? { status: 202, data: { accepted: true } } : { status: 503, problem: 'SERVICE_UNAVAILABLE' };
      await this.finish(tx, { row, owner: row.ownerToken, fresh: false }, replay);
      return { replay };
    }
    await tx.authRequest.update({ where: { id: row.id }, data: { ownerToken: owner, leaseUntil } });
    return { owned: { row, owner, fresh: false } };
  }

  async lock(tx: AuthTransaction, owned: OwnedRequest): Promise<AuthRequest> {
    await tx.$queryRaw`SELECT id FROM auth_requests WHERE id = ${owned.row.id} FOR UPDATE`;
    const row = await tx.authRequest.findUniqueOrThrow({ where: { id: owned.row.id } });
    if (row.state !== 'pending' || row.ownerToken !== owned.owner) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
    return row;
  }

  async finish(tx: AuthTransaction, owned: OwnedRequest, outcome: AuthOutcome, userId?: string): Promise<void> {
    const result = await tx.authRequest.updateMany({ where: {
      id: owned.row.id, ownerToken: owned.owner, state: 'pending',
    }, data: { state: outcome.problem ? 'failed' : 'succeeded', statusCode: outcome.status,
      resultCode: outcome.problem ?? null, result: outcome.data ?? { retryAfterSeconds: outcome.retryAfterSeconds ?? 0 },
      ...(userId === undefined ? {} : { userId }) } });
    if (result.count !== 1) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
  }

  private outcome(row: AuthRequest): AuthOutcome {
    if (row.state === 'failed') {
      if (!row.resultCode || !Object.hasOwn(AUTH_PROBLEMS, row.resultCode)) throw unavailable();
      const result = row.result as { retryAfterSeconds?: unknown } | null;
      const seconds = result?.retryAfterSeconds;
      return { status: AUTH_PROBLEMS[row.resultCode as AuthProblemCode][0], problem: row.resultCode as AuthProblemCode,
        ...(typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= 86400 ? { retryAfterSeconds: seconds } : {}) };
    }
    if (row.operation === 'register' || row.operation === 'register_direct') return { status: 201, data: { registered: true } };
    if (row.operation === 'change_password') return { status: 200, data: { changed: true } };
    if (row.operation === 'issue_reset') return { status: 202, data: { accepted: true } };
    if (row.operation === 'reset_password') return { status: 200, data: { reset: true } };
    const result = row.result as { challengeId?: unknown; expiresAt?: unknown } | null;
    if (!result || typeof result.challengeId !== 'string' || !/^[a-f0-9]{32}$/.test(result.challengeId) ||
      typeof result.expiresAt !== 'string' || !Number.isFinite(Date.parse(result.expiresAt))) throw unavailable();
    return { status: 202, data: { challengeId: result.challengeId, expiresAt: result.expiresAt, retryAfterSeconds: 60 } };
  }
}

export function publicResult(outcome: AuthOutcome): Prisma.InputJsonObject {
  if (outcome.problem) throw new AuthProblem(outcome.problem, outcome.retryAfterSeconds);
  if (!outcome.data) throw unavailable();
  return outcome.data;
}
