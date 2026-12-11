import { Injectable } from '@nestjs/common';
import type { AuthRequest, Prisma } from '../generated/prisma/client.js';
import { AuthKeys, equalDigest, sha256 } from './auth-config.js';
import { AUTH_PROBLEMS, AuthProblem, unavailable, type AuthProblemCode, type ValidationDetail } from './auth-error.js';
import { authId, RECEIPT_MS } from './auth-rate-limiter.js';
import type { AuthTransaction } from './auth-store.js';

export interface AuthOutcome {
  status: number;
  data?: Prisma.InputJsonObject;
  problem?: AuthProblemCode;
  retryAfterSeconds?: number;
  // 失败结果里的字段级校验原因随回执持久化，重放时仍能还原具体约束名。
  validation?: ValidationDetail;
  // 按成功形态落库的兼容回执。旧版本遇到不认识的结果码会抛 503，使回退后原请求无法恢复，
  // 因此带 data 的失败结果仍写 succeeded，由新版按 resultCode 还原真实结果。
  compatReceipt?: boolean;
}

function storedValidation(result: unknown): ValidationDetail | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const value = (result as { validation?: unknown }).validation;
  if (value === null || typeof value !== 'object') return undefined;
  const { field, constraint } = value as { field?: unknown; constraint?: unknown };
  if ((field !== 'password' && field !== 'newPassword') ||
    (constraint !== 'passwordFormat' && constraint !== 'passwordWeak')) return undefined;
  return { field, constraint };
}

// 请求变体标记存放在 result 里：旧版本只读 challengeId 与 expiresAt，会忽略该字段。
// 不能放进指纹，否则旧版本算不出同一指纹，回退后原请求会变成 409 而无法恢复。
function storedVariant(result: unknown): string | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const value = (result as { variant?: unknown }).variant;
  return typeof value === 'string' ? value : undefined;
}
type PhoneWrite = 'register' | 'reset' | 'change' | 'bind' | 'rebind';
export type AuthOperation = 'issue_registration' | 'register' | 'register_direct' | 'change_password' | 'issue_reset' | 'reset_password'
  | `issue_phone_${'register' | 'reset' | 'change' | 'bind' | 'rebind_old' | 'rebind_new'}`
  | `phone_${PhoneWrite}`;

export interface OwnedRequest { row: AuthRequest; owner: string; fresh: boolean }
export type RequestClaim = { owned: OwnedRequest } | { replay: AuthOutcome };

@Injectable()
export class AuthRequests {
  constructor(private readonly keys: AuthKeys) {}

  async claim(tx: AuthTransaction, key: string, operation: AuthOperation,
    semantic: readonly unknown[], now: Date, variant?: string): Promise<RequestClaim> {
    const id = authId(), owner = authId(), keyHash = sha256(key);
    const keyId = this.keys.config.activeKeyId;
    const fingerprint = this.keys.digest(keyId, 'request', [operation, ...semantic]);
    const phoneIssue = operation.startsWith('issue_phone_');
    const leaseUntil = new Date(now.getTime() + (operation.startsWith('issue_') ? 10000 : 30000));
    await tx.$executeRaw`INSERT INTO auth_requests
      (id, key_hash, operation, key_id, fingerprint, owner_token, lease_until, created_at, expires_at)
      VALUES (${id}, ${keyHash}, ${operation}, ${keyId}, ${fingerprint}, ${owner}, ${leaseUntil}, ${now}, ${new Date(now.getTime() + RECEIPT_MS)})
      ON DUPLICATE KEY UPDATE key_hash = key_hash`;
    const row = await tx.authRequest.findUniqueOrThrow({ where: { keyHash } });
    if (row.expiresAt.getTime() <= now.getTime()) throw new AuthProblem('CHALLENGE_INVALID');
    if (row.operation !== operation || !equalDigest(row.fingerprint,
      this.keys.digest(row.keyId, 'request', [operation, ...semantic]))) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
    // 模式标记不进指纹，否则旧版本算不出同一指纹、回退后原请求无法恢复；
    // 改在回执上比对：同一标识切换模式按「内容不同」拒绝，不执行新写入。
    // 刚插入的行没有回执，owner 相同即视为本次新建。
    if (row.ownerToken !== owner && storedVariant(row.result) !== variant) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
    if (row.state !== 'pending') return { replay: this.outcome(row) };
    if (row.ownerToken === owner) {
      // 与回执创建原子提交，并以实际回执期限延长，不能只使用更早的入口时间。
      await tx.$executeRaw`UPDATE auth_key_versions SET retain_until = GREATEST(retain_until, ${row.expiresAt})
        WHERE id = ${row.keyId} AND fingerprint = ${this.keys.keyFingerprint(row.keyId)}`;
      const version = await tx.authKeyVersion.findUniqueOrThrow({ where: { id: row.keyId } });
      if (version.fingerprint !== this.keys.keyFingerprint(row.keyId) || version.retainUntil.getTime() < row.expiresAt.getTime()) throw unavailable();
      return { owned: { row, owner, fresh: true } };
    }
    if (operation === 'issue_phone_reset') {
      const replay = this.challengeOutcome(row);
      if (row.leaseUntil <= now) {
        if (row.challengeId) await tx.phoneAuthChallenge.updateMany({ where: { id: row.challengeId, state: 'pending' }, data: { state: 'failed' } });
        await this.finish(tx, { row, owner: row.ownerToken, fresh: false }, replay, undefined, storedVariant(row.result));
      }
      return { replay };
    }
    if (row.leaseUntil.getTime() > now.getTime()) {
      if (operation === 'issue_reset') return { replay: { status: 202, data: { accepted: true } } };
      throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
    }
    if (phoneIssue) {
      if (row.challengeId) await tx.phoneAuthChallenge.updateMany({ where: { id: row.challengeId, state: 'pending' }, data: { state: 'failed' } });
      const replay: AuthOutcome = { status: 503, problem: 'SERVICE_UNAVAILABLE' };
      await this.finish(tx, { row, owner: row.ownerToken, fresh: false }, replay, undefined, storedVariant(row.result));
      return { replay };
    }
    if (operation === 'issue_registration' || operation === 'issue_reset') {
      if (operation === 'issue_registration' && row.challengeId) await tx.authChallenge.updateMany({ where: { id: row.challengeId, state: 'pending' }, data: { state: 'failed' } });
      const replay: AuthOutcome = operation === 'issue_reset' ? { status: 202, data: { accepted: true } } : { status: 503, problem: 'SERVICE_UNAVAILABLE' };
      await this.finish(tx, { row, owner: row.ownerToken, fresh: false }, replay, undefined, storedVariant(row.result));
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

  async finish(tx: AuthTransaction, owned: OwnedRequest, outcome: AuthOutcome, userId?: string, variant?: string): Promise<void> {
    const validation: Prisma.InputJsonObject = outcome.validation === undefined ? {}
      : { validation: { field: outcome.validation.field, constraint: outcome.validation.constraint } };
    const payload: Prisma.InputJsonObject = outcome.data ?? { ...validation, retryAfterSeconds: outcome.retryAfterSeconds ?? 0 };
    const updated = await tx.authRequest.updateMany({ where: {
      id: owned.row.id, ownerToken: owned.owner, state: 'pending',
    }, data: { state: outcome.problem && outcome.compatReceipt !== true ? 'failed' : 'succeeded', statusCode: outcome.status,
      resultCode: outcome.problem ?? null,
      result: variant === undefined ? payload : { ...payload, variant },
      ...(userId === undefined ? {} : { userId }) } });
    if (updated.count !== 1) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
  }

  private outcome(row: AuthRequest): AuthOutcome {
    // 兼容回执按成功形态落库，旧版本读成同形 202；新版据 resultCode 还原真实失败。
    if (row.state === 'succeeded' && row.resultCode && Object.hasOwn(AUTH_PROBLEMS, row.resultCode)) {
      return { status: AUTH_PROBLEMS[row.resultCode as AuthProblemCode][0], problem: row.resultCode as AuthProblemCode };
    }
    if (row.state === 'failed') {
      if (!row.resultCode || !Object.hasOwn(AUTH_PROBLEMS, row.resultCode)) throw unavailable();
      const result = row.result as { retryAfterSeconds?: unknown } | null;
      const seconds = result?.retryAfterSeconds;
      const validation = storedValidation(row.result);
      return { status: AUTH_PROBLEMS[row.resultCode as AuthProblemCode][0], problem: row.resultCode as AuthProblemCode,
        ...(validation === undefined ? {} : { validation }),
        ...(typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= 86400 ? { retryAfterSeconds: seconds } : {}) };
    }
    if (row.operation === 'register' || row.operation === 'register_direct' || row.operation === 'phone_register') return { status: 201, data: { registered: true } };
    if (row.operation === 'change_password' || row.operation === 'phone_change') return { status: 200, data: { changed: true } };
    if (row.operation === 'issue_reset') return { status: 202, data: { accepted: true } };
    if (row.operation === 'reset_password' || row.operation === 'phone_reset') return { status: 200, data: { reset: true } };
    if (row.operation === 'phone_bind') return { status: 200, data: { bound: true } };
    if (row.operation === 'phone_rebind') return { status: 200, data: { rebound: true } };
    return this.challengeOutcome(row);
  }

  private challengeOutcome(row: AuthRequest): AuthOutcome {
    const result = row.result as { challengeId?: unknown; expiresAt?: unknown } | null;
    if (!result || typeof result.challengeId !== 'string' || !/^[a-f0-9]{32}$/.test(result.challengeId) ||
      typeof result.expiresAt !== 'string' || !Number.isFinite(Date.parse(result.expiresAt))) throw unavailable();
    return { status: 202, data: { challengeId: result.challengeId, expiresAt: result.expiresAt, retryAfterSeconds: 60 } };
  }
}

export function publicResult(outcome: AuthOutcome): Prisma.InputJsonObject {
  if (outcome.problem) throw new AuthProblem(outcome.problem, outcome.retryAfterSeconds,
    outcome.validation?.field, outcome.validation?.constraint);
  if (!outcome.data) throw unavailable();
  return outcome.data;
}
