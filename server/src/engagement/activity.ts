import type { Prisma } from '../generated/prisma/client.js';
import { businessDay, dayDate, engagementId, recordTaskEnabled, RULES } from './rules.js';
export const ENGAGEMENT_CLOCK = Symbol('ENGAGEMENT_CLOCK');
export type EngagementClock = (tx: Prisma.TransactionClient) => Promise<Date>;

export async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!(row?.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new Error('ENGAGEMENT_CLOCK_INVALID');
  return row.now;
}

/** Called only inside an authorized source transaction, after its user lock. */
export async function recordActivity(tx: Prisma.TransactionClient, userId: string, sourceId: string, kind: 'ledger' | 'import') {
  // The durable activation instant, rather than a public feature switch, owns
  // collection. After activation a failed insert must abort the source write.
  const control = await tx.engagementControl.findUnique({ where: { id: 1 } });
  if (!control?.startedAt) return;
  const now = await databaseNow(tx);
  if (now < control.startedAt) return;
  const acceptedDay = businessDay(now);
  const day = dayDate(acceptedDay);
  const useRecordTask = recordTaskEnabled(acceptedDay);
  await tx.activityDay.upsert({ where: { userId_businessDay: { userId, businessDay: day } },
    create: { userId, businessDay: day, rulesVersion: RULES }, update: {} });
  // The source already holds the user lock. Persist first-batch eligibility here,
  // before asynchronous delivery can reorder events or retry a failed consumer.
  const priorImport = kind === 'import' && !useRecordTask ? await tx.engagementEvent.findFirst({
    where: { userId, kind: 'import', businessDay: day }, select: { id: true },
  }) : undefined;
  const event = { userId, sourceId, rulesVersion: RULES, businessDay: day, createdAt: now, nextAttemptAt: now };
  await tx.engagementEvent.create({ data: { ...event, id: engagementId(), kind,
    ...(kind === 'import' ? { rewardResult: { eligible: !useRecordTask && !priorImport } } : {}) } });
  if (kind === 'ledger' && useRecordTask && !await tx.engagementEvent.findFirst({
    where: { userId, kind: 'record', businessDay: day }, select: { id: true },
  })) {
    await tx.engagementEvent.create({ data: { ...event, id: engagementId(), kind: 'record' } });
  }
}
