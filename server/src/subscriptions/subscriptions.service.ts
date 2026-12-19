import { createHash } from 'node:crypto';
import { ConflictException, HttpException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { SubscriptionCycle } from '../generated/prisma/enums.js';
import { businessDateAt } from '../ledger/business-date.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_SUBSCRIPTION_VERSION, type SubscriptionDraft, type SubscriptionPatch } from './subscription-input.js';
import {
  evaluateSubscriptionReminders, formatSubscriptionDate, RenewalDateOutOfRange, resumeRenewalOn,
  revokePendingOccurrence, subscriptionDate, syncSubscriptionOccurrence,
} from './subscription-reminders.js';

export const SUBSCRIPTION_CLOCK = Symbol('SUBSCRIPTION_CLOCK');

const rowSelect = {
  id: true, name: true, amountMinor: true, cycle: true, nextRenewalOn: true, renewalDay: true,
  leadDays: true, note: true, enabled: true, version: true, lastConfirmedOn: true, canceledAt: true,
  createRequestHash: true, createSnapshot: true, lastWriteVersion: true, lastWriteHash: true,
} as const;

type PresentableRow = {
  id: string; name: string; amountMinor: bigint; cycle: SubscriptionCycle;
  nextRenewalOn: Date; renewalDay: number | null; leadDays: number | null; note: string | null;
  enabled: boolean; version: number;
};

function present(row: PresentableRow) {
  return {
    id: row.id,
    name: row.name,
    amount: formatMinorAmount(row.amountMinor),
    cycle: row.cycle,
    nextRenewalOn: formatSubscriptionDate(row.nextRenewalOn),
    leadDays: row.leadDays,
    note: row.note,
    enabled: row.enabled,
    version: row.version,
  };
}

function dayOf(date: string): number {
  return Number(date.slice(8, 10));
}

function hashRequest(payload: Record<string, unknown>): string {
  const ordered = Object.keys(payload).sort().map((key) => [key, payload[key]]);
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

function draftPayload(draft: SubscriptionDraft): Record<string, unknown> {
  return {
    amount: draft.amountMinor.toString(),
    cycle: draft.cycle,
    leadDays: draft.leadDays,
    name: draft.name,
    nextRenewalOn: draft.nextRenewalOn,
    note: draft.note,
  };
}

function patchPayload(patch: SubscriptionPatch): Record<string, unknown> {
  const payload: Record<string, unknown> = { version: patch.expectedVersion };
  if (patch.name !== undefined) payload['name'] = patch.name;
  if (patch.amountMinor !== undefined) payload['amount'] = patch.amountMinor.toString();
  if (patch.cycle !== undefined) payload['cycle'] = patch.cycle;
  if (patch.nextRenewalOn !== undefined) payload['nextRenewalOn'] = patch.nextRenewalOn;
  if (Object.hasOwn(patch, 'leadDays')) payload['leadDays'] = patch.leadDays ?? null;
  if (Object.hasOwn(patch, 'note')) payload['note'] = patch.note ?? null;
  if (patch.enabled !== undefined) payload['enabled'] = patch.enabled;
  return payload;
}

const versionConflict = () => new ConflictException({
  code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT, message: '订阅已在其他地方更新，请重新读取',
});

const renewalConflict = () => new ConflictException({
  code: ErrorCode.SUBSCRIPTION_RENEWAL_DATE_CONFLICT, message: '续费日必须晚于最近一次已确认的续费日',
});

const idempotencyConflict = () => new ConflictException({
  code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '订阅标识已用于不同的创建请求',
});

@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    @Inject(SUBSCRIPTION_CLOCK) private readonly now: () => Date,
  ) {}

  private async authorized<T>(identity: Identity, write: boolean,
    work: (tx: Prisma.TransactionClient) => Promise<T>, client: PrismaClient = this.prisma): Promise<T> {
    try {
      return await client.$transaction(async (tx) => {
        if (write) await this.sessions.authorizeWrite(tx, identity);
        else await this.sessions.authorizeRead(tx, identity);
        return work(tx);
      }, { isolationLevel: write ? 'ReadCommitted' : 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException();
    }
  }

  list(identity: Identity) {
    return this.authorized(identity, false, async (tx) => {
      const rows = await tx.subscription.findMany({
        where: { userId: identity.userId, deletedAt: null },
        orderBy: [{ nextRenewalOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: rowSelect,
      });
      return { items: rows.map(present) };
    });
  }

  async create(identity: Identity, draft: SubscriptionDraft) {
    const today = businessDateAt(this.now());
    const requestHash = hashRequest(draftPayload(draft));
    return this.authorized(identity, true, async (tx) => {
      const existing = await tx.subscription.findUnique({
        where: { id: draft.id }, select: { ...rowSelect, userId: true },
      });
      if (existing) {
        if (existing.userId !== identity.userId) throw new AuthProblem('NOT_FOUND');
        // Same id and same request replays the first response, even after later edits.
        if (existing.createRequestHash !== requestHash) throw idempotencyConflict();
        const snapshot = existing.createSnapshot === null
          ? present(existing)
          : JSON.parse(existing.createSnapshot) as ReturnType<typeof present>;
        return { subscription: snapshot, replayed: true };
      }
      const row = await tx.subscription.create({
        data: {
          id: draft.id, userId: identity.userId, name: draft.name, amountMinor: draft.amountMinor,
          cycle: draft.cycle, nextRenewalOn: subscriptionDate(draft.nextRenewalOn),
          renewalDay: dayOf(draft.nextRenewalOn), leadDays: draft.leadDays, note: draft.note,
          enabled: true, version: 1, canceledAt: null, createRequestHash: requestHash,
        },
        select: rowSelect,
      });
      const body = present(row);
      // The snapshot and the first reminder are committed with the row itself.
      await tx.subscription.update({ where: { id: row.id }, data: { createSnapshot: JSON.stringify(body) } });
      await syncSubscriptionOccurrence(tx, { userId: identity.userId, subscription: row, today });
      return { subscription: body, replayed: false };
    });
  }

  async update(identity: Identity, id: string, patch: SubscriptionPatch) {
    const today = businessDateAt(this.now());
    const now = this.now();
    const requestHash = hashRequest(patchPayload(patch));
    return this.authorized(identity, true, async (tx) => {
      const current = await tx.subscription.findFirst({
        where: { id, userId: identity.userId, deletedAt: null }, select: rowSelect,
      });
      if (!current) throw new AuthProblem('NOT_FOUND');
      // Replay means this exact request was the last write AND the subscription has not
      // moved since. A confirmation or cancel that advanced the version invalidates it,
      // so replaying the old patch must conflict instead of reporting success.
      if (current.lastWriteVersion === patch.expectedVersion &&
          current.lastWriteHash === requestHash &&
          current.version === patch.expectedVersion + 1) {
        return present(current);
      }
      if (current.version !== patch.expectedVersion || current.version === MAX_SUBSCRIPTION_VERSION) {
        throw versionConflict();
      }

      const currentDate = formatSubscriptionDate(current.nextRenewalOn);
      const lastConfirmed = current.lastConfirmedOn === null ? null : formatSubscriptionDate(current.lastConfirmedOn);
      const dateChanged = patch.nextRenewalOn !== undefined && patch.nextRenewalOn !== currentDate;
      if (dateChanged && lastConfirmed !== null && patch.nextRenewalOn! <= lastConfirmed) throw renewalConflict();

      const cycle = patch.cycle ?? current.cycle;
      const renewalDay = dateChanged ? dayOf(patch.nextRenewalOn!) : current.renewalDay;
      let nextRenewalOn = dateChanged ? subscriptionDate(patch.nextRenewalOn!) : current.nextRenewalOn;
      const enabled = patch.enabled ?? current.enabled;
      let canceledAt = current.canceledAt;

      if (!enabled && current.enabled) canceledAt = now;
      if (enabled && !current.enabled) {
        // Resuming skips past periods and never replays the last confirmed period.
        try {
          nextRenewalOn = subscriptionDate(resumeRenewalOn(
            dateChanged ? patch.nextRenewalOn! : currentDate, cycle, renewalDay, today, lastConfirmed,
          ));
        } catch (error) {
          if (error instanceof RenewalDateOutOfRange) throw renewalConflict();
          throw error;
        }
        canceledAt = null;
      } else if (enabled) {
        canceledAt = null;
      }

      const next = {
        name: patch.name ?? current.name,
        amountMinor: patch.amountMinor ?? current.amountMinor,
        cycle,
        nextRenewalOn,
        renewalDay,
        leadDays: Object.hasOwn(patch, 'leadDays') ? patch.leadDays ?? null : current.leadDays,
        note: Object.hasOwn(patch, 'note') ? patch.note ?? null : current.note,
        enabled,
      };
      // A patch that changes nothing keeps the version and the current occurrence id.
      if (sameState(current, next) && (patch.enabled === undefined || patch.enabled === current.enabled)) {
        return present(current);
      }

      const updated = await tx.subscription.updateMany({
        where: { id, userId: identity.userId, version: patch.expectedVersion, deletedAt: null },
        data: {
          ...next,
          canceledAt,
          lastWriteVersion: patch.expectedVersion,
          lastWriteHash: requestHash,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw versionConflict();
      const row = await tx.subscription.findUniqueOrThrow({ where: { id }, select: rowSelect });
      if (row.enabled) await syncSubscriptionOccurrence(tx, { userId: identity.userId, subscription: row, today });
      else await revokePendingOccurrence(tx, identity.userId, id);
      return present(row);
    });
  }

  async cancel(identity: Identity, id: string, expectedVersion: number) {
    return this.authorized(identity, true, async (tx) => {
      const current = await tx.subscription.findFirst({
        where: { id, userId: identity.userId, deletedAt: null }, select: rowSelect,
      });
      if (!current) throw new AuthProblem('NOT_FOUND');
      // Cancelling twice is the same outcome; only a stale version on a live subscription conflicts.
      if (!current.enabled) return { canceled: true, version: current.version };
      if (current.version !== expectedVersion || current.version === MAX_SUBSCRIPTION_VERSION) throw versionConflict();
      const updated = await tx.subscription.updateMany({
        where: { id, userId: identity.userId, version: expectedVersion, deletedAt: null },
        data: { enabled: false, canceledAt: this.now(), version: { increment: 1 } },
      });
      if (updated.count !== 1) throw versionConflict();
      await revokePendingOccurrence(tx, identity.userId, id);
      const row = await tx.subscription.findUniqueOrThrow({ where: { id }, select: rowSelect });
      return { canceled: true, version: row.version };
    });
  }

  softDelete(identity: Identity, id: string, version: number) {
    const userId = identity.userId;
    return this.authorized(identity, true, async (tx) => {
      const current = await tx.subscription.findFirst({
        where: { id, userId }, select: { version: true, canceledAt: true, deletedAt: true },
      });
      if (!current) throw new AuthProblem('NOT_FOUND');
      if (current.deletedAt !== null) {
        if (version > current.version) throw versionConflict();
        return { deleted: true, version: current.version };
      }
      if (version !== current.version || version === MAX_SUBSCRIPTION_VERSION) throw versionConflict();
      const now = this.now();
      const updated = await tx.subscription.updateMany({
        where: { id, userId, version, deletedAt: null },
        data: { deletedAt: now, enabled: false, canceledAt: current.canceledAt ?? now, version: { increment: 1 } },
      });
      if (updated.count !== 1) throw versionConflict();
      await revokePendingOccurrence(tx, userId, id);
      return { deleted: true, version: version + 1 };
    });
  }

  async evaluate(identity: Identity) {
    const today = businessDateAt(this.now());
    return this.authorized(identity, true, async (tx) => {
      const created = await evaluateSubscriptionReminders(tx, { userId: identity.userId, today });
      return { evaluated: true, created };
    });
  }
}

function sameState(row: PresentableRow, next: {
  name: string; amountMinor: bigint; cycle: string; nextRenewalOn: Date; renewalDay: number | null;
  leadDays: number | null; note: string | null; enabled: boolean;
}): boolean {
  return row.name === next.name && row.amountMinor === next.amountMinor && row.cycle === next.cycle
    && formatSubscriptionDate(row.nextRenewalOn) === formatSubscriptionDate(next.nextRenewalOn)
    && row.renewalDay === next.renewalDay && row.leadDays === next.leadDays && row.note === next.note
    && row.enabled === next.enabled;
}
