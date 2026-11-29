import { jest } from '@jest/globals';
import { AiAuthorizationService } from '../../src/ai/ai-authorization.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { SessionService } from '../../src/auth/session.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';

describe('问答开启与分类撤回的边界', () => {
  const identity = { userId: 'a'.repeat(32), sessionId: 'b'.repeat(32) };
  function fixture() {
    let consent = { revision: 'c'.repeat(64), granted: false };
    const jobs = [
      { userId: identity.userId, state: 'queued', consentRevision: consent.revision },
      { userId: identity.userId, state: 'running', consentRevision: consent.revision },
      { userId: identity.userId, state: 'cancelled', consentRevision: consent.revision },
      { userId: 'd'.repeat(32), state: 'queued', consentRevision: consent.revision },
    ];
    const refresh = jest.fn(async ({ where, data }: { where: { userId: string; state: { in: string[] }; consentRevision: string }; data: { consentRevision: string } }) => {
      for (const job of jobs) if (job.userId === where.userId && where.state.in.includes(job.state) && job.consentRevision === where.consentRevision) {
        job.consentRevision = data.consentRevision;
      }
      return { count: 2 };
    });
    const tx = { aiConsent: { findUnique: async () => consent, upsert: async ({ update }: { update: typeof consent }) => { consent = update; return consent; } },
      aiForegroundScope: { findUnique: async () => null }, aiClassificationJob: { updateMany: refresh } };
    const prisma = { $transaction: async <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => work(tx as unknown as Prisma.TransactionClient) } as unknown as PrismaService;
    const service = new AiAuthorizationService(prisma, { authorizeWrite: async () => {} } as unknown as SessionService, () => new Date('2026-11-29T00:00:00Z'));
    return { service, jobs, refresh, current: () => consent };
  }
  it('仅开启问答时只延续本人仍有效的分类范围，问答仍获得新修订号', async () => {
    const { service, jobs, current } = fixture(), old = current().revision;
    const result = await service.set(identity, { revision: old, granted: true });
    expect(result.granted).toBe(true); expect(result.revision).not.toBe(old);
    expect(jobs.slice(0, 2).map(job => job.consentRevision)).toEqual([result.revision, result.revision]);
    expect(jobs.slice(2).map(job => job.consentRevision)).toEqual([old, old]);
  });
  it('已关闭时明确撤回，再开启也不续接旧任务', async () => {
    const { service, jobs, refresh, current } = fixture(), old = current().revision;
    const withdrawn = await service.set(identity, { revision: old, granted: false });
    expect(withdrawn.revision).not.toBe(old); expect(refresh).not.toHaveBeenCalled();
    await service.set(identity, { revision: withdrawn.revision, granted: true });
    expect(jobs.map(job => job.consentRevision)).toEqual([old, old, old, old]);
  });
  it('开启、撤回、再开启保留撤回事实，不重新授权原任务', async () => {
    const { service, jobs, current } = fixture();
    const enabled = await service.set(identity, { revision: current().revision, granted: true });
    const withdrawn = await service.set(identity, { revision: enabled.revision, granted: false });
    const reopened = await service.set(identity, { revision: withdrawn.revision, granted: true });
    expect(jobs.slice(0, 2).map(job => job.consentRevision)).toEqual([enabled.revision, enabled.revision]);
    expect(reopened.revision).not.toBe(enabled.revision);
  });
});
