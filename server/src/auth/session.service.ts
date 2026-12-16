import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthKeys, equalDigest, sha256 } from './auth-config.js';
import { AUTH_CLOCK, AuthProblem, type AuthClock } from './auth-error.js';
import { authId, AuthRateLimiter, RECEIPT_MS } from './auth-rate-limiter.js';
import { AuthDatabaseFailure, AuthStore, type AuthTransaction } from './auth-store.js';
import { PasswordHasher } from './password-hasher.js';

const DUMMY_HASH = `scrypt$1$131072$8$1$${'0'.repeat(32)}$${'0'.repeat(128)}`;
const invalid = (): AuthProblem => new AuthProblem('AUTHENTICATION_FAILED');
const DAY = 86400000;

/**
 * 会话是否仍然有效——**鉴权与「在线状态」的唯一判据**。
 *
 * 管理台的在线状态必须由同一函数推导，不能另写一份「最近活动」判断：
 * 两套判据一旦漂移，界面就会把已被撤销或已过期的会话显示成在线。
 * 判据本身不取锁，调用方负责在事务快照内读取（见 checkSnapshot 的说明）。
 */
export function isSessionLive(user: {
  id: string; enabled: boolean | number | bigint; securityVersion: number;
} | undefined, session: {
  userId: string; securityVersion: number; expiresAt: Date; lastUsedAt: Date; revokedAt: Date | null;
} | undefined, now: Date): boolean {
  if (!user || !session || session.userId !== user.id || Number(user.enabled) !== 1 || session.revokedAt ||
    session.expiresAt <= now || session.lastUsedAt.getTime() + DAY <= now.getTime()) return false;
  return session.securityVersion === user.securityVersion;
}

export interface Identity { userId: string; sessionId: string }

export interface SelfProfile {
  userId: string;
  account: string;
  nickname: string | null;
}

@Injectable()
export class SessionService {
  constructor(private readonly store: AuthStore, private readonly keys: AuthKeys,
    private readonly rates: AuthRateLimiter, private readonly hasher: PasswordHasher,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock) {}

  async login(account: string, password: string, key: string): Promise<{ token: string; expiresAt: string }> {
    const prepared = await this.store.transaction(async (tx) => {
      const now = this.clock(), id = authId(), owner = authId(), keyHash = sha256(key);
      const keyId = this.keys.config.activeKeyId;
      const fingerprint = this.keys.digest(keyId, 'request', ['login', account, password]);
      await tx.$executeRaw`INSERT INTO auth_requests
        (id, key_hash, operation, key_id, fingerprint, owner_token, lease_until, created_at, expires_at)
        VALUES (${id}, ${keyHash}, 'login', ${keyId}, ${fingerprint}, ${owner}, ${new Date(now.getTime() + 30000)}, ${now}, ${new Date(now.getTime() + RECEIPT_MS)})
        ON DUPLICATE KEY UPDATE key_hash = key_hash`;
      const row = await tx.authRequest.findUniqueOrThrow({ where: { keyHash } });
      if (row.expiresAt <= now) throw invalid();
      if (row.operation !== 'login' || !equalDigest(row.fingerprint,
        this.keys.digest(row.keyId, 'request', ['login', account, password]))) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
      if (row.state === 'failed') return { failed: true as const };
      if (row.state === 'pending' && row.ownerToken !== owner && row.leaseUntil > now)
        throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
      const buckets = await this.rates.lockAccount(tx, account);
      const eventId = await this.rates.reserveLogin(tx, buckets, now, row.id);
      await tx.authRequest.update({ where: { id: row.id }, data: { state: 'pending', ownerToken: owner,
        leaseUntil: new Date(now.getTime() + 30000) } });
      await tx.$executeRaw`UPDATE auth_key_versions SET retain_until = GREATEST(retain_until, ${row.expiresAt}) WHERE id = ${row.keyId}`;
      const user = await tx.user.findUnique({ where: { account } });
      return { failed: false as const, requestId: row.id, owner, eventId, user };
    });
    if (prepared.failed) throw invalid();
    let matches: boolean;
    try {
      matches = await this.hasher.verify(password, prepared.user?.passwordHash ?? DUMMY_HASH);
    } catch (error) {
      // 派生容量或依赖故障不是密码失败；释放本次预算并允许原请求接管重试。
      await this.store.transaction(async (tx) => {
        const released = await tx.authRequest.updateMany({ where: {
          id: prepared.requestId, state: 'pending', ownerToken: prepared.owner,
        }, data: { leaseUntil: this.clock() } });
        if (released.count === 1) await tx.authRateEvent.deleteMany({ where: { id: prepared.eventId } });
      });
      throw error;
    }
    const token = randomBytes(32).toString('base64url');
    let result: { token: string; expiresAt: string } | null;
    try {
      result = await this.store.transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM auth_requests WHERE id = ${prepared.requestId} FOR UPDATE`;
        const request = await tx.authRequest.findUniqueOrThrow({ where: { id: prepared.requestId } });
        if (request.state !== 'pending' || request.ownerToken !== prepared.owner) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
        const snapshot = prepared.user;
        if (snapshot) await tx.$queryRaw`SELECT id FROM users WHERE id = ${snapshot.id} FOR UPDATE`;
        const current = snapshot ? await tx.user.findUnique({ where: { id: snapshot.id } }) : null;
        if (!matches || !snapshot?.enabled || !current?.enabled || current.securityVersion !== snapshot.securityVersion ||
          current.passwordHash !== snapshot.passwordHash) {
          await tx.authRequest.update({ where: { id: request.id }, data: { state: 'failed', resultCode: 'AUTHENTICATION_FAILED', statusCode: 401 } });
          return null;
        }
        const now = this.clock(), expiresAt = new Date(now.getTime() + 7 * DAY);
        await tx.authSession.updateMany({ where: { loginRequestId: request.id }, data: { revokedAt: now, loginRequestId: null } });
        await tx.authSession.create({ data: { id: authId(), userId: snapshot.id, tokenHash: sha256(token),
          securityVersion: snapshot.securityVersion, loginRequestId: request.id, createdAt: now, lastUsedAt: now, expiresAt } });
        await tx.authRateEvent.deleteMany({ where: { id: prepared.eventId } });
        await tx.authRequest.update({ where: { id: request.id }, data: { state: 'succeeded', userId: snapshot.id, statusCode: 200 } });
        return { token, expiresAt: expiresAt.toISOString() };
      });
    } catch (error) {
      if (error instanceof AuthDatabaseFailure) {
        try {
          // This conditional update waits for the issuance transaction's row lock: pending means it did not commit.
          await this.store.transaction(async (tx) => {
            const released = await tx.authRequest.updateMany({ where: {
              id: prepared.requestId, state: 'pending', ownerToken: prepared.owner,
            }, data: { leaseUntil: this.clock() } });
            if (released.count === 1) await tx.authRateEvent.deleteMany({ where: { id: prepared.eventId } });
          });
        } catch { /* Outcome is still unknown: retain the reservation and return the original 503. */ }
      }
      throw error;
    }
    if (!result) throw invalid();
    return result;
  }

  async authenticate(token: string): Promise<Identity> {
    const result = await this.store.transaction(async (tx) => {
      const session = await tx.authSession.findUnique({ where: { tokenHash: sha256(token) } });
      if (!session) return null;
      return this.checkLocked(tx, { userId: session.userId, sessionId: session.id }, true);
    });
    if (!result) throw invalid();
    return result;
  }

  private async checkLocked(tx: AuthTransaction, identity: Identity, touch = false): Promise<Identity | null> {
    // Locking reads return current rows even if the caller already created a REPEATABLE READ snapshot.
    // Always acquire the user lock before the session lock, matching logout and credential changes.
    const users = await tx.$queryRaw<Array<{ id: string; enabled: boolean | number | bigint; securityVersion: number }>>`
      SELECT id, enabled, security_version AS securityVersion FROM users
      WHERE id = ${identity.userId} FOR UPDATE`;
    const sessions = await tx.$queryRaw<Array<{
      id: string; userId: string; securityVersion: number;
      expiresAt: Date; lastUsedAt: Date; revokedAt: Date | null;
    }>>`
      SELECT id, user_id AS userId, security_version AS securityVersion,
        expires_at AS expiresAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt
      FROM auth_sessions WHERE id = ${identity.sessionId} FOR UPDATE`;
    const result = this.evaluate(users[0], sessions[0]);
    if (!result) return null;
    if (touch) await tx.authSession.update({ where: { id: result.sessionId }, data: { lastUsedAt: this.clock() } });
    return result;
  }

  /**
   * 只读校验：不做 `FOR UPDATE`，因此不会在事务存活期间占住账号与会话的排他锁。
   * 读取路径（如预算进度）可能长时间等待数据库，若持锁等待会把同账号的鉴权、
   * 登出与写入一起拖住；这里改为在调用方事务的快照内读取状态。
   * 代价是看不到「事务开始之后」才发生的撤销——那等价于请求在撤销前到达。
   */
  private async checkSnapshot(tx: AuthTransaction, identity: Identity): Promise<Identity | null> {
    const users = await tx.$queryRaw<Array<{ id: string; enabled: boolean | number | bigint; securityVersion: number }>>`
      SELECT id, enabled, security_version AS securityVersion FROM users
      WHERE id = ${identity.userId}`;
    const sessions = await tx.$queryRaw<Array<{
      id: string; userId: string; securityVersion: number;
      expiresAt: Date; lastUsedAt: Date; revokedAt: Date | null;
    }>>`
      SELECT id, user_id AS userId, security_version AS securityVersion,
        expires_at AS expiresAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt
      FROM auth_sessions WHERE id = ${identity.sessionId}`;
    return this.evaluate(users[0], sessions[0]);
  }

  private evaluate(user: { id: string; enabled: boolean | number | bigint; securityVersion: number } | undefined,
    session: {
      id: string; userId: string; securityVersion: number;
      expiresAt: Date; lastUsedAt: Date; revokedAt: Date | null;
    } | undefined): Identity | null {
    if (!isSessionLive(user, session, this.clock())) return null;
    return { userId: user!.id, sessionId: session!.id };
  }

  async authorizeWrite(tx: AuthTransaction, identity: Identity): Promise<void> {
    if (!await this.checkLocked(tx, identity)) throw invalid();
  }

  /** 只读路径使用：校验撤销、过期与安全版本，但不取排他锁。 */
  async authorizeRead(tx: AuthTransaction, identity: Identity): Promise<void> {
    if (!await this.checkSnapshot(tx, identity)) throw invalid();
  }

  /**
   * 当前会话对应的可读身份。
   * 与 /users/me 的投影保持一致，供 App 与管理端展示账号/昵称，避免界面只能显示 32 位用户 ID。
   */
  async me(identity: Identity): Promise<SelfProfile> {
    return this.store.transaction(async (tx) => {
      await this.authorizeRead(tx, identity);
      const user = await tx.user.findUnique({
        where: { id: identity.userId },
        select: { id: true, account: true, profile: { select: { nickname: true } } },
      });
      if (!user) throw invalid();
      return { userId: user.id, account: user.account, nickname: user.profile?.nickname ?? null };
    });
  }

  async logout(token: string): Promise<{ loggedOut: true }> {
    await this.store.transaction(async (tx) => {
      const session = await tx.authSession.findUnique({ where: { tokenHash: sha256(token) } });
      if (!session) return;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${session.userId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id = ${session.id} FOR UPDATE`;
      await tx.authSession.updateMany({ where: { id: session.id, revokedAt: null }, data: { revokedAt: this.clock() } });
    });
    return { loggedOut: true };
  }
}
