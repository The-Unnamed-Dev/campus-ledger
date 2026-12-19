import { adminListPage } from '../common/admin-page.js';
import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { requireAdmin } from '../auth/admin-role.js';
import type { Identity } from '../auth/session.service.js';
import type { AiCredentialOperation, Prisma } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { AiCredentialCrypto, credentialEnvironment, credentialFingerprint } from './ai-credential-crypto.js';
import { type CredentialChange, invalidCredentialRequest } from './ai-credential-input.js';
import { AiDecision } from './ai-input.js';
import { AiModelClient } from './ai-model-client.js';
import { AI_MODEL, AI_PROVIDER, AiModelCredentials, currentCredentialVersion, isCurrentCredentialVersion,
  lockCredentialEnvironment, type AiModelCredential } from './ai-model-credentials.js';
import { AiModelUsageStore } from './ai-model-usage.store.js';
import { projectCostRates, projectDailyBudget } from './ai-token-pricing.js';

type Tx = Prisma.TransactionClient;
const id = () => randomBytes(16).toString('hex');
export const VALIDATION_BODY = JSON.stringify({ model: AI_MODEL, instructions: '仅回复 OK。',
  input: '项目合成凭据验证，不含用户数据。', stream: false, store: false, reasoning: { effort: 'none' }, max_output_tokens: 32 });

export function credentialOperationView(row: AiCredentialOperation, now: Date) {
  const expired = row.state === 'validating' && row.expiresAt <= now;
  return { operationKey: row.operationKey, actorId: row.actorId, action: row.action, slot: row.slot,
    state: expired ? 'unknown' : row.state, reason: expired ? 'outcome_unknown' : row.reason,
    revision: row.revision, createdAt: row.createdAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null };
}

@Injectable()
export class AiCredentialService {
  constructor(private readonly authorization: AiAuthorizationService, private readonly crypto: AiCredentialCrypto,
    private readonly client: AiModelClient, private readonly usage: AiModelUsageStore,
    private readonly credentials: AiModelCredentials, @Inject(AI_CLOCK) private readonly now: () => Date) {}

  private admin<T>(identity: Identity, work: (tx: Tx, environment: string) => Promise<T>): Promise<T> {
    return this.authorization.write(identity, async tx => {
      await requireAdmin(tx, identity.userId);
      const environment = credentialEnvironment();
      await lockCredentialEnvironment(tx, environment);
      return work(tx, environment);
    });
  }

  list(identity: Identity) {
    return this.admin(identity, async (tx, environment) => {
      const pool = await tx.aiCredentialPool.findUnique({ where: { environment } });
      const rows = await tx.aiManagedCredential.findMany({ where: { environment }, orderBy: { slot: 'asc' },
        select: { slot: true, enabled: true, version: true, verifiedAt: true } });
      const items = rows.map(row => ({ ...row, verifiedAt: row.verifiedAt.toISOString(),
        ...(!isCurrentCredentialVersion(row.version) && { enabled: false, requiresReplacement: true }),
      }));
      return { environment, model: AI_MODEL, revision: pool?.revision ?? 0, paused: !this.credentials.enabled(),
        enabledCount: items.filter(row => row.enabled).length, items };
    });
  }

  get(identity: Identity, operationKey: string) {
    return this.admin(identity, async (tx, environment) => {
      const row = await tx.aiCredentialOperation.findUnique({ where: {
        environment_actorId_operationKey: { environment, actorId: identity.userId, operationKey },
      } });
      return row ? credentialOperationView(row, this.now()) : null;
    });
  }

  audit(identity: Identity, before?: string, page?: string) {
    return this.admin(identity, async (tx, environment) => {
      const cursor = before ? await tx.aiCredentialOperation.findFirst({ where: { id: before, environment } }) : null;
      if (before && !cursor) throw invalidCredentialRequest();
      const result = await adminListPage(page, 50,
        () => tx.aiCredentialOperation.count({ where: { environment } }),
        window => tx.aiCredentialOperation.findMany({
          where: { environment, ...(cursor && { OR: [
            { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ] }) },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...window,
        }));
      return { ...result, items: result.items.map(row => credentialOperationView(row, this.now())) };
    });
  }

  async change(identity: Identity, operationKey: string, change: CredentialChange) {
    // Claiming the durable operation and its possible-send fact must be confirmed before any
    // network call. Replays only read that fact; they never repeat validation or mutation.
    const prepared = await this.admin(identity, async (tx, environment) => {
      const digest = this.crypto.digest(JSON.stringify(change));
      const old = await tx.aiCredentialOperation.findUnique({ where: {
        environment_actorId_operationKey: { environment, actorId: identity.userId, operationKey },
      } });
      if (old) {
        if (old.requestDigest !== digest) throw new AiDecision({ code: 'IDEMPOTENCY_CONFLICT', message: '原操作键已用于其他密钥操作' }, 409);
        return { operation: old };
      }
      const pool = await tx.aiCredentialPool.upsert({ where: { environment }, create: { environment }, update: {} });
      const now = this.now();
      const expiresAt = new Date(now.getTime() + 90_000);
      let operation = await tx.aiCredentialOperation.create({ data: {
        id: id(), environment, actorId: identity.userId, operationKey, requestDigest: digest,
        action: change.action, slot: change.slot ?? null, revision: pool.revision,
        state: 'validating', createdAt: now, expiresAt,
      } });
      const reject = async (reason: string) => ({ operation: await tx.aiCredentialOperation.update({
        where: { id: operation.id }, data: { state: 'rejected', reason, finishedAt: now },
      }) });
      if (pool.revision !== change.revision) return reject('configuration_conflict');
      const target = change.slot ? await tx.aiManagedCredential.findUnique({ where: { environment_slot: { environment, slot: change.slot } } }) : null;
      if (change.slot && !target) return reject('slot_not_found');
      if (change.action === 'enable' && !isCurrentCredentialVersion(target!.version)) return reject('credential_provider_changed');
      if (change.action === 'disable') {
        const revision = pool.revision + 1;
        await tx.aiManagedCredential.update({ where: { environment_slot: { environment, slot: change.slot! } },
          data: { enabled: false, ...(isCurrentCredentialVersion(target!.version) && {
            version: currentCredentialVersion(revision, target!.slot),
          }) } });
        await tx.aiCredentialPool.update({ where: { environment }, data: { revision } });
        return { operation: await tx.aiCredentialOperation.update({ where: { id: operation.id },
          data: { state: 'applied', revision, finishedAt: now } }) };
      }
      if (!this.credentials.enabled()) return reject('unavailable');
      const key = change.key ?? (target ? this.crypto.open(target.ciphertext, environment) : '');
      const fingerprint = credentialFingerprint(key);
      const duplicate = await tx.aiManagedCredential.findUnique({ where: { environment_fingerprint: { environment, fingerprint } } });
      if (duplicate && duplicate.slot !== change.slot && change.action !== 'verify') return reject('duplicate_credential');
      let slot = change.slot;
      if (change.action === 'add') {
        const last = await tx.aiManagedCredential.aggregate({ where: { environment }, _max: { slot: true } });
        slot = (last._max.slot ?? 0) + 1;
        if (slot > 255) return reject('pool_full');
      }
      if (await tx.aiModelCall.findFirst({ where: { environment, credentialLeaseKey: fingerprint, leaseUntil: { gt: now } } })) {
        return reject('capacity_limit');
      }
      const cap = projectDailyBudget(), rates = projectCostRates();
      if (!cap || !rates) return reject('unavailable');
      const budgetDay = businessDateAt(now);
      // A bounded synthetic request has no ledger/context. Reserve a conservative 4096 input
      // tokens and the explicitly requested 32 output tokens in the shared project budget.
      const reserve = 4096n * BigInt(Math.max(rates.cached, rates.uncached)) + 32n * BigInt(rates.output);
      const used = await tx.aiModelCall.aggregate({ where: { environment, budgetDay }, _sum: { budgetCharge: true } });
      if ((used._sum.budgetCharge ?? 0n) + reserve > cap) return reject('budget_limit');
      await tx.aiModelCall.create({ data: {
        operationId: operation.id, environment, model: AI_MODEL, provider: AI_PROVIDER, scope: 'credential_validation', budgetDay,
        slot: 0, credentialLeaseKey: fingerprint, claimedAt: now, leaseUntil: expiresAt, dispatch: 'possible',
        priceVersion: 'credential-validation-v1', quoteCached: 0, quoteUncached: 0, quoteOutput: 0,
        costCached: rates.cached, costUncached: rates.uncached, costOutput: rates.output, budgetCharge: reserve,
      } });
      operation = await tx.aiCredentialOperation.update({ where: { id: operation.id }, data: { slot: slot ?? null } });
      const credential: AiModelCredential = { provider: AI_PROVIDER, model: AI_MODEL, slot: 0, key, version: 'validation' };
      return { operation, credential };
    });
    if (!prepared.credential) return credentialOperationView(prepared.operation, this.now());

    let response: ReturnType<AiModelClient['start']> | undefined;
    // Permission and the pause switch are checked again at the actual transport handoff. There
    // is no network wait inside the transaction. A lost handoff acknowledgement is never retried.
    await this.admin(identity, async (tx) => {
      const current = await tx.aiCredentialOperation.findUniqueOrThrow({ where: { id: prepared.operation.id } });
      if (current.expiresAt <= this.now() || !this.credentials.enabled()) return;
      response = this.client.start(prepared.credential!, VALIDATION_BODY,
        current.expiresAt.getTime() - this.now().getTime(), new AbortController().signal);
    });
    if (!response) {
      await this.usage.observe(prepared.operation.id, { dispatch: 'not_sent' });
      return this.complete(identity, prepared.operation.id, change, prepared.credential, 'unavailable');
    }
    const outcome = await response.response;
    await this.usage.observe(prepared.operation.id, { dispatch: outcome.kind === 'failure' && !outcome.responded ? 'possible' : 'sent',
      terminal: !(outcome.kind === 'failure' && outcome.reason === 'outcome_unknown'), usage: outcome.usage });
    return this.complete(identity, prepared.operation.id, change, prepared.credential,
      outcome.kind === 'answer' ? undefined : outcome.kind === 'failure' ? outcome.reason : 'invalid_answer');
  }

  private complete(identity: Identity, operationId: string, change: CredentialChange, credential: AiModelCredential, failure?: string) {
    return this.admin(identity, async (tx, environment) => {
      const operation = await tx.aiCredentialOperation.findUniqueOrThrow({ where: { id: operationId } });
      if (operation.state !== 'validating') return credentialOperationView(operation, this.now());
      const pool = await tx.aiCredentialPool.findUniqueOrThrow({ where: { environment } });
      const now = this.now();
      const reason = failure ?? (operation.expiresAt <= now ? 'outcome_unknown' :
        pool.revision !== change.revision ? 'configuration_conflict' : undefined);
      let revision = pool.revision;
      if (!reason && change.action !== 'verify') {
        revision++;
        const slot = operation.slot!;
        const saved = { ciphertext: this.crypto.seal(credential.key, environment), fingerprint: credentialFingerprint(credential.key),
          enabled: true, version: currentCredentialVersion(revision, slot), verifiedAt: now };
        await tx.aiManagedCredential.upsert({ where: { environment_slot: { environment, slot: operation.slot! } },
          create: { environment, slot, ...saved }, update: saved });
        await tx.aiCredentialPool.update({ where: { environment }, data: { revision } });
      }
      const result = await tx.aiCredentialOperation.update({ where: { id: operationId }, data: {
        state: reason === 'outcome_unknown' ? 'unknown' : reason ? 'rejected' : change.action === 'verify' ? 'verified' : 'applied',
        reason: reason ?? null, revision, finishedAt: now,
      } });
      return credentialOperationView(result, now);
    });
  }
}
