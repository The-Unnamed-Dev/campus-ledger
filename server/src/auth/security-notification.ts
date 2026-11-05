import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { AUTH_CLOCK, type AuthClock } from './auth-error.js';
import { AuthStore, type AuthTransaction } from './auth-store.js';
import { AUTH_DELIVERY, deliverWithinBudget, type AuthDelivery } from './delivery.js';

type Notice = { status: 'pending' | 'sending' | 'sent' | 'failed'; attempts: number; leaseUntil?: string };
function notice(value: unknown): Notice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = (value as { notification?: unknown }).notification;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const n = item as Record<string, unknown>;
  if (!['pending', 'sending', 'sent', 'failed'].includes(String(n.status)) ||
    typeof n.attempts !== 'number' || !Number.isInteger(n.attempts) || n.attempts < 0 || n.attempts > 3 ||
    (n.leaseUntil !== undefined && typeof n.leaseUntil !== 'string')) return undefined;
  return n as Notice;
}

@Injectable()
export class SecurityNotification implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  constructor(private readonly store: AuthStore, @Inject(AUTH_DELIVERY) private readonly delivery: AuthDelivery,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock) {}

  async enqueue(tx: AuthTransaction, requestId: string, operation: 'change_password' | 'reset_password'): Promise<void> {
    const result: Prisma.InputJsonObject = {
      ...(operation === 'change_password' ? { changed: true } : { reset: true }),
      notification: { status: 'pending', attempts: 0 },
    };
    await tx.authRequest.update({ where: { id: requestId }, data: { result } });
  }

  onModuleInit(): void {
    this.timer = setInterval(() => { void this.poll(); }, 30000);
    this.timer.unref();
  }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const ids = await this.store.transaction(async (tx) => tx.authRequest.findMany({
        where: { state: 'succeeded', operation: { in: ['change_password', 'reset_password'] },
          expiresAt: { gt: this.clock() }, OR: [
            { result: { path: '$.notification.status', equals: 'pending' } },
            { result: { path: '$.notification.status', equals: 'sending' } },
          ] }, select: { id: true }, take: 50,
      }));
      for (const row of ids) await this.deliver(row.id);
    } catch { /* The durable state remains available for a later bounded attempt. */ }
    finally { this.running = false; }
  }

  async deliver(id: string): Promise<void> {
    const claimed = await this.store.transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT id FROM auth_requests WHERE id = ? FOR UPDATE', id);
      const row = await tx.authRequest.findUnique({ where: { id }, include: { user: { include: { contacts: true } } } });
      const previous = notice(row?.result);
      if (!row || row.state !== 'succeeded' || !row.userId || !previous || previous.status === 'sent' ||
        previous.status === 'failed' || row.expiresAt <= this.clock()) return null;
      if (previous.status === 'sending' && previous.leaseUntil &&
        new Date(previous.leaseUntil).getTime() > this.clock().getTime()) return null;
      const result = row.result as Prisma.JsonObject;
      if (previous.attempts >= 3 || !row.user?.contacts.length) {
        await tx.authRequest.update({ where: { id }, data: { result: { ...result,
          notification: { status: 'failed', attempts: previous.attempts } } as Prisma.InputJsonObject } });
        return null;
      }
      const current: Notice = { status: 'sending', attempts: previous.attempts + 1,
        leaseUntil: new Date(this.clock().getTime() + 10000).toISOString() };
      await tx.authRequest.update({ where: { id }, data: { result: { ...result, notification: current } as Prisma.InputJsonObject } });
      return { contact: row.user.contacts[0]!, current };
    });
    if (!claimed) return;
    let ok = true;
    try { await deliverWithinBudget(this.delivery, { challengeId: id, contactType: claimed.contact.type,
      contact: claimed.contact.contact, code: '', securityNotice: true }); }
    catch { ok = false; }
    await this.store.transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT id FROM auth_requests WHERE id = ? FOR UPDATE', id);
      const row = await tx.authRequest.findUnique({ where: { id } });
      const current = notice(row?.result);
      if (!row || !current || current.status !== 'sending' || current.leaseUntil !== claimed.current.leaseUntil ||
        current.attempts !== claimed.current.attempts) return;
      const next: Notice = { status: ok ? 'sent' : current.attempts >= 3 ? 'failed' : 'pending', attempts: current.attempts };
      await tx.authRequest.update({ where: { id }, data: {
        result: { ...(row.result as Prisma.JsonObject), notification: next } as Prisma.InputJsonObject,
      } });
    });
  }
}
