
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { sha256 } from '../auth/auth-config.js';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AiDecision, aiConflict, aiConsentRequired, parseYearList } from './ai-input.js';
import { activeClassification } from './ai-classification-input.js';

export const AI_CLOCK = Symbol('AI_CLOCK');

type Tx = Prisma.TransactionClient;
type Consent = { revision: string; granted: boolean };
type ConsentState = Consent & { extendedGranted: boolean };
type Scope = { revision: string; active: boolean; additionalYears: number[] };

function initialRevision(kind: 'consent' | 'foreground', id: string): string {
  return sha256(`campus-ledger:ai:${kind}:initial:${id}`);
}

function newRevision(): string {
  return randomBytes(32).toString('hex');
}

@Injectable()
export class AiAuthorizationService {
  private readonly logger = new Logger(AiAuthorizationService.name);

  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService,
    @Inject(AI_CLOCK) private readonly now: () => Date) {}

  async write<T>(identity: Identity, operation: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(async tx => {
        // The account lock is shared with logout, consent changes, and transport handoff.
        await this.sessions.authorizeWrite(tx, identity);
        return operation(tx);
      }, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 });
    } catch (error) {
      if (error instanceof AuthProblem || error instanceof AiDecision) throw error;
      this.logger.warn('小禾授权事务结果未确认');
      throw new ServiceUnavailableException();
    }
  }

  async consent(tx: Tx, identity: Identity, locked = false): Promise<ConsentState> {
    // A result transaction may already have a repeatable read snapshot.
    const persisted = locked
      ? (await tx.$queryRaw<Array<{ revision: string; granted: boolean | number | bigint; extendedRevision: string | null }>>`
        SELECT revision, granted, extended_revision AS extendedRevision FROM ai_consents WHERE user_id = ${identity.userId} FOR UPDATE
      `)[0]
      : await tx.aiConsent.findUnique({
        where: { userId: identity.userId }, select: { revision: true, granted: true, extendedRevision: true },
      });
    if (!persisted) return { revision: initialRevision('consent', identity.userId), granted: false, extendedGranted: false };
    const granted = Number(persisted.granted) === 1;
    return { revision: persisted.revision, granted, extendedGranted: granted && persisted.extendedRevision === persisted.revision };
  }

  /** Durable job recovery checks an already locked account, without fabricating a login session. */
  async consentRevisionForUser(tx: Tx, userId: string): Promise<string> {
    const row = await tx.aiConsent.findUnique({ where: { userId }, select: { revision: true } });
    return row?.revision ?? initialRevision('consent', userId);
  }

  async scope(tx: Tx, identity: Identity, consent: Consent, locked = false): Promise<Scope> {
    const persisted = locked
      ? (await tx.$queryRaw<Array<{
        revision: string; active: boolean | number | bigint; consentRevision: string; additionalYears: unknown;
      }>>`
        SELECT revision, active, consent_revision AS consentRevision, additional_years AS additionalYears
        FROM ai_foreground_scopes WHERE session_id = ${identity.sessionId} FOR UPDATE
      `)[0]
      : await tx.aiForegroundScope.findUnique({ where: { sessionId: identity.sessionId } });
    const revision = persisted?.revision ?? initialRevision('foreground', identity.sessionId);
    if (!persisted || Number(persisted.active) !== 1 || !consent.granted || persisted.consentRevision !== consent.revision) {
      return { revision, active: false, additionalYears: [] };
    }
    try {
      const stored = persisted.additionalYears;
      const additionalYears = parseYearList(typeof stored === 'string' ? JSON.parse(stored) : stored);
      return { revision, active: true, additionalYears };
    } catch {
      throw new Error('小禾会话授权数据无效');
    }
  }

  async requireScope(tx: Tx, identity: Identity, revision: string, locked = false) {
    const consent = await this.consent(tx, identity, locked);
    if (!consent.granted) throw aiConsentRequired();
    const scope = await this.scope(tx, identity, consent, locked);
    if (!scope.active || scope.revision !== revision) throw aiConflict();
    return { consent, scope };
  }

  private async state(tx: Tx, identity: Identity, consent?: ConsentState) {
    const current = consent ?? await this.consent(tx, identity);
    return {
      ...current, currentYear: Number(businessDateAt(this.now()).slice(0, 4)),
      foreground: await this.scope(tx, identity, current),
    };
  }

  get(identity: Identity) {
    return this.write(identity, tx => this.state(tx, identity));
  }

  set(identity: Identity, input: Consent & { extended?: boolean }) {
    return this.write(identity, async tx => {
      const current = await this.consent(tx, identity);
      if (current.revision !== input.revision) throw aiConflict();
      if (current.granted && input.granted) {
        if (!input.extended || current.extendedGranted) return this.state(tx, identity, current);
        await tx.aiConsent.update({ where: { userId: identity.userId },
          data: { extendedRevision: current.revision, updatedAt: this.now() } });
        return this.state(tx, identity, { ...current, extendedGranted: true });
      }
      const revision = newRevision();
      const extendedGranted = input.granted && input.extended === true;
      const replacement = { revision, granted: input.granted, extendedRevision: extendedGranted ? revision : null, updatedAt: this.now() };
      const consent = await tx.aiConsent.upsert({
        where: { userId: identity.userId },
        create: { userId: identity.userId, ...replacement }, update: replacement,
        select: { revision: true, granted: true },
      });
      if (input.granted) {
        // Granting question access preserves only still-valid one-off classification consent.
        // An explicit withdrawal already changed the revision, so old jobs cannot be revived.
        await tx.aiClassificationJob.updateMany({
          where: { userId: identity.userId, state: activeClassification, consentRevision: current.revision },
          data: { consentRevision: consent.revision },
        });
      }
      return this.state(tx, identity, { ...consent, extendedGranted });
    });
  }

  open(identity: Identity, expected: { revision: string; consentRevision: string }) {
    return this.write(identity, async tx => {
      const consent = await this.consent(tx, identity);
      if (!consent.granted) throw aiConsentRequired();
      const previous = await this.scope(tx, identity, consent);
      if (expected.consentRevision !== consent.revision || expected.revision !== previous.revision) throw aiConflict();
      const replacement = {
        revision: newRevision(), consentRevision: consent.revision, active: true, additionalYears: [],
      };
      await tx.aiForegroundScope.upsert({
        where: { sessionId: identity.sessionId },
        create: { sessionId: identity.sessionId, ...replacement }, update: replacement,
      });
      return this.state(tx, identity, consent);
    });
  }

  grantYears(identity: Identity, expected: { revision: string; years: number[] }) {
    return this.write(identity, async tx => {
      const { consent, scope } = await this.requireScope(tx, identity, expected.revision);
      const currentYear = Number(businessDateAt(this.now()).slice(0, 4));
      const additionalYears = [...new Set([...scope.additionalYears, ...expected.years.filter(year => year !== currentYear)])]
        .sort((left, right) => left - right);
      await tx.aiForegroundScope.update({
        where: { sessionId: identity.sessionId }, data: { additionalYears },
      });
      return this.state(tx, identity, consent);
    });
  }

  end(identity: Identity, expectedRevision: string) {
    return this.write(identity, async tx => {
      const consent = await this.consent(tx, identity);
      const previous = await this.scope(tx, identity, consent);
      if (expectedRevision !== previous.revision) throw aiConflict();
      // Also rotate if the scope was already inactive, so a queued open cannot revive it.
      const replacement = {
        revision: newRevision(), consentRevision: consent.revision, active: false, additionalYears: [],
      };
      await tx.aiForegroundScope.upsert({
        where: { sessionId: identity.sessionId },
        create: { sessionId: identity.sessionId, ...replacement }, update: replacement,
      });
      return this.state(tx, identity, consent);
    });
  }
}
