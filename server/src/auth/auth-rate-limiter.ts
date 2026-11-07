import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthKeys } from './auth-config.js';
import { AUTH_CLOCK, AuthProblem, unavailable, type AuthClock } from './auth-error.js';
import { AuthKeyRing } from './auth-key-ring.js';
import { AuthStore, type AuthTransaction } from './auth-store.js';

export const authId = (): string => randomBytes(16).toString('hex');
export const RECEIPT_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AuthRateLimiter {
  constructor(private readonly store: AuthStore, private readonly keys: AuthKeys,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock, private readonly keyRing: AuthKeyRing) {}

  async source(ip: string): Promise<void> {
    await this.store.transaction(async (tx) => {
      const now = this.clock();
      await this.keyRing.ensure(tx, now, new Date(now.getTime() + RECEIPT_MS));
      const buckets = await this.lockSubject(tx, 'source', [ip]);
      await this.take(tx, buckets, 'request', now, 60, 15 * 60 * 1000);
    });
  }

  async lockTarget(tx: AuthTransaction, type: string, contact: string): Promise<string[]> {
    return this.lockSubject(tx, 'target', [type, contact]);
  }

  async lockResetActivation(tx: AuthTransaction, type: string, contact: string): Promise<string[]> {
    return this.lockSubject(tx, 'reset_activation', [type, contact]);
  }

  async lockAccount(tx: AuthTransaction, account: string): Promise<string[]> {
    return this.lockSubject(tx, 'account', [account]);
  }

  async reserveLogin(tx: AuthTransaction, buckets: string[], now: Date, requestId: string): Promise<string> {
    return this.reservePassword(tx, buckets, now, requestId, 'login_fail');
  }

  async reserveChange(tx: AuthTransaction, buckets: string[], now: Date, requestId: string): Promise<string> {
    const existing = await tx.authRateEvent.findUnique({ where: { id: requestId } });
    if (existing && (existing.kind !== 'change_pending' || !buckets.includes(existing.bucketId))) throw unavailable();
    const events = await tx.authRateEvent.findMany({ where: { bucketId: { in: buckets }, OR: [
      { kind: 'change_fail', createdAt: { gt: new Date(now.getTime() - 900000) } },
      { kind: 'change_pending', id: { not: requestId }, createdAt: { gt: new Date(now.getTime() - 30000) } },
    ] }, orderBy: { createdAt: 'asc' }, take: 5 });
    if (events.length >= 5) {
      const firstExpiry = Math.min(...events.map((event) => event.createdAt.getTime() +
        (event.kind === 'change_pending' ? 30000 : 900000)));
      throw new AuthProblem('RATE_LIMITED', Math.max(1, Math.ceil((firstExpiry - now.getTime()) / 1000)));
    }
    if (existing) {
      // A lease takeover renews the in-flight reservation; it is not a failed-password event.
      await tx.authRateEvent.update({ where: { id: requestId }, data: { createdAt: now } });
    } else {
      const bucket = await tx.authRateBucket.findFirstOrThrow({ where: { id: { in: buckets }, keyId: this.keys.config.activeKeyId } });
      await tx.authRateEvent.create({ data: { id: requestId, bucketId: bucket.id, kind: 'change_pending', createdAt: now } });
    }
    return requestId;
  }

  private async reservePassword(tx: AuthTransaction, buckets: string[], now: Date, requestId: string,
    kind: 'login_fail' | 'change_fail'): Promise<string> {
    // A pending request owns one reservation across lease takeovers, including unknown commit outcomes.
    const existing = await tx.authRateEvent.findUnique({ where: { id: requestId } });
    if (existing) {
      if (existing.kind !== kind || !buckets.includes(existing.bucketId)) throw unavailable();
      if (existing.createdAt.getTime() + 900000 > now.getTime()) return existing.id;
      await tx.authRateEvent.delete({ where: { id: requestId } });
    }
    const events = await tx.authRateEvent.findMany({ where: { bucketId: { in: buckets }, kind,
      createdAt: { gt: new Date(now.getTime() - 900000) } }, orderBy: { createdAt: 'asc' }, take: 5 });
    if (events.length >= 5) throw new AuthProblem('RATE_LIMITED', Math.max(1,
      Math.ceil((events[0]!.createdAt.getTime() + 900000 - now.getTime()) / 1000)));
    const bucket = await tx.authRateBucket.findFirstOrThrow({ where: { id: { in: buckets }, keyId: this.keys.config.activeKeyId } });
    await tx.authRateEvent.create({ data: { id: requestId, bucketId: bucket.id, kind, createdAt: now } });
    return requestId;
  }

  private async lockSubject(tx: AuthTransaction, scope: string, identity: string[]): Promise<string[]> {
    const buckets = [...this.keys.config.keys.keys()].map((keyId) => ({
      keyId, id: this.keys.digest(keyId, 'rate', [scope, ...identity]),
    })).sort((a, b) => a.id.localeCompare(b.id));
    for (const bucket of buckets) {
      // 此无副作用更新同时取得行锁；所有请求用同一顺序，包含轮换中的旧版本。
      await tx.$executeRaw`INSERT INTO auth_rate_buckets (id, key_id) VALUES (${bucket.id}, ${bucket.keyId})
        ON DUPLICATE KEY UPDATE id = id`;
    }
    return buckets.map((bucket) => bucket.id);
  }

  async send(tx: AuthTransaction, buckets: string[], now: Date): Promise<void> {
    const last = await tx.authRateEvent.findFirst({ where: { bucketId: { in: buckets }, kind: 'send' },
      orderBy: { createdAt: 'desc' } });
    if (last && last.createdAt.getTime() + 60000 > now.getTime()) {
      throw new AuthProblem('RATE_LIMITED', Math.ceil((last.createdAt.getTime() + 60000 - now.getTime()) / 1000));
    }
    await this.take(tx, buckets, 'send', now, 5, 60 * 60 * 1000);
  }

  async verify(tx: AuthTransaction, buckets: string[], now: Date): Promise<void> {
    await this.take(tx, buckets, 'verify', now, 10, 15 * 60 * 1000);
  }

  private async take(tx: AuthTransaction, buckets: string[], kind: string, now: Date, limit: number, window: number): Promise<void> {
    const events = await tx.authRateEvent.findMany({
      where: { bucketId: { in: buckets }, kind, createdAt: { gt: new Date(now.getTime() - window) } },
      orderBy: { createdAt: 'asc' }, take: limit,
    });
    if (events.length >= limit) {
      throw new AuthProblem('RATE_LIMITED', Math.max(1, Math.ceil((events[0]!.createdAt.getTime() + window - now.getTime()) / 1000)));
    }
    // 只在活动桶记一次事件；读取时合并旧版本，不能复制事件造成翻倍。
    const bucket = await tx.authRateBucket.findFirstOrThrow({
      where: { id: { in: buckets }, keyId: this.keys.config.activeKeyId },
    });
    await tx.authRateEvent.create({ data: { id: authId(), bucketId: bucket.id, kind, createdAt: now } });
  }
}
