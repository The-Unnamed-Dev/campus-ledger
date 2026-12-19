import type { SessionService } from '../../src/auth/session.service.js';
import { ErrorCode } from '../../src/common/errors/error-codes.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { SubscriptionsService } from '../../src/subscriptions/subscriptions.service.js';
import { formatSubscriptionDate, subscriptionDate } from '../../src/subscriptions/subscription-reminders.js';
import { createStore, type OccurrenceRow, type SubRow } from './fake-store.js';

const owner = 'u'.repeat(32);
const other = 'v'.repeat(32);
const identity = { userId: owner, sessionId: 's' };

function row(overrides: Partial<SubRow> = {}): SubRow {
  return {
    id: 'a'.repeat(32), userId: owner, name: '视频会员', amountMinor: 2500n, cycle: 'monthly',
    nextRenewalOn: subscriptionDate('2026-12-03'), renewalDay: 3, leadDays: null, note: null,
    enabled: true, version: 1, canceledAt: null, deletedAt: null, lastConfirmedOn: null, createRequestHash: null,
    createSnapshot: null, lastWriteVersion: null, lastWriteHash: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

function occurrence(overrides: Partial<OccurrenceRow> = {}): OccurrenceRow {
  return {
    id: 'e'.repeat(12) + '7' + 'f'.repeat(19), userId: owner, subscriptionId: 'a'.repeat(32),
    periodOn: subscriptionDate('2026-12-03'), title: '视频会员 将于 2026-12-03 续费',
    detail: '每期 25.00 元。确认后按周期顺延到下一期。', confirmedAt: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), ...overrides,
  };
}

function harness(
  initial: SubRow[] = [],
  { preferences = { subscriptionEnabled: true, subscriptionLeadDays: 3 }, occurrences = [] as OccurrenceRow[] } = {},
) {
  const store = createStore({ subscriptions: initial, occurrences, preferences });
  const prisma = {
    $transaction: async (work: (client: typeof store.tx) => Promise<unknown>) => work(store.tx),
  } as unknown as PrismaService;
  const sessions = {
    authorizeRead: async () => undefined, authorizeWrite: async () => undefined,
  } as unknown as SessionService;
  // 2026-12-01 10:00 Beijing time.
  const service = new SubscriptionsService(prisma, sessions, () => new Date('2026-12-01T02:00:00.000Z'));
  return { service, ...store };
}

const draft = {
  id: 'b'.repeat(32), name: '视频会员', amountMinor: 2500n, cycle: 'monthly' as const,
  nextRenewalOn: '2026-12-03', leadDays: null, note: null,
};

describe('订阅软删除', () => {
  test('启用中删除撤回未确认提醒，保留确认历史和创建快照，重试不再推进', async () => {
    const { service, subs, occ } = harness();
    const first = await service.create(identity, draft);
    expect(occ).toHaveLength(1);
    const history = occurrence({ subscriptionId: draft.id, periodOn: subscriptionDate('2026-11-03'), confirmedAt: new Date() });
    occ.push(history);
    const result = { deleted: true, version: 2 };
    await expect(service.softDelete(identity, draft.id, 1)).resolves.toEqual(result);
    const now = new Date('2026-12-01T02:00:00.000Z');
    expect(subs[0]).toMatchObject({ enabled: false, version: 2, deletedAt: now, canceledAt: now });
    await expect(service.list(identity)).resolves.toEqual({ items: [] });
    await expect(service.create(identity, draft)).resolves.toEqual({ ...first, replayed: true });
    await expect(service.evaluate(identity)).resolves.toMatchObject({ created: 0 });
    expect(occ).toEqual([history]);
    for (const version of [1, 2]) await expect(service.softDelete(identity, draft.id, version)).resolves.toEqual(result);
    await expect(service.softDelete(identity, draft.id, 3)).rejects.toMatchObject({
      response: { code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT },
    });
    await expect(service.update(identity, draft.id, { expectedVersion: 2, enabled: true })).rejects.toMatchObject({ status: 404 });
    await expect(service.cancel(identity, draft.id, 2)).rejects.toMatchObject({ status: 404 });
    expect(subs).toHaveLength(1);
    expect(subs[0]!.version).toBe(2);
  });

  test('已停用仍可见，越权和过期删除无副作用，匹配版本删除保留原停用时间', async () => {
    const canceledAt = new Date('2026-11-30T00:00:00Z');
    const initial = row({ enabled: false, canceledAt, version: 2 });
    const { service, subs } = harness([initial]);
    await expect(service.softDelete({ ...identity, userId: other }, initial.id, 2)).rejects.toMatchObject({ status: 404 });
    await expect(service.softDelete(identity, initial.id, 1)).rejects.toMatchObject({ status: 409 });
    expect(subs).toEqual([initial]);
    expect((await service.list(identity)).items).toHaveLength(1);
    await expect(service.softDelete(identity, initial.id, 2)).resolves.toEqual({ deleted: true, version: 3 });
    expect(subs[0]).toMatchObject({ canceledAt, deletedAt: expect.any(Date) });
    expect((await service.list(identity)).items).toHaveLength(0);
  });

  test('达到版本上限时拒绝递增，已删除记录仍能重试', async () => {
    const full = row({ version: 2147483647 });
    const { service, subs } = harness([full]);
    await expect(service.softDelete(identity, full.id, full.version)).rejects.toMatchObject({ status: 409 });
    expect(subs).toEqual([full]);
    const deleted = harness([row({ version: full.version, enabled: false, deletedAt: new Date() })]);
    await expect(deleted.service.softDelete(identity, full.id, full.version))
      .resolves.toEqual({ deleted: true, version: full.version });
  });
});

describe('订阅登记', () => {
  test('登记后返回规范金额、保存日号并生成窗口内的待确认提醒', async () => {
    const { service, subs, occ } = harness();
    const { subscription: created } = await service.create(identity, draft);
    expect(created).toEqual({
      id: 'b'.repeat(32), name: '视频会员', amount: '25.00', cycle: 'monthly', nextRenewalOn: '2026-12-03',
      leadDays: null, note: null, enabled: true, version: 1,
    });
    expect(subs[0]!.renewalDay).toBe(3);
    expect(occ).toHaveLength(1);
    expect(occ[0]!.subscriptionId).toBe('b'.repeat(32));
  });

  test('窗口外的订阅不生成提醒', async () => {
    const { service, occ } = harness();
    await service.create(identity, { ...draft, nextRenewalOn: '2026-12-20' });
    expect(occ).toHaveLength(0);
  });

  test('同一 id 与内容的创建重放返回首次快照，即使之后改过', async () => {
    const { service, subs, occ } = harness();
    const first = await service.create(identity, draft);
    await service.update(identity, first.subscription.id, { expectedVersion: 1, name: '改过的名字' });
    const replay = await service.create(identity, draft);
    expect(replay.replayed).toBe(true);
    expect(replay.subscription).toEqual(first.subscription);
    expect(subs).toHaveLength(1);
    expect(subs[0]!.name).toBe('改过的名字');
    expect(subs[0]!.version).toBe(2);
    expect(occ).toHaveLength(1);
  });

  test('同一 id 但内容不同按幂等冲突拒绝', async () => {
    const { service } = harness();
    await service.create(identity, draft);
    await expect(service.create(identity, { ...draft, amountMinor: 3000n }))
      .rejects.toMatchObject({ response: { code: ErrorCode.IDEMPOTENCY_CONFLICT } });
  });

  test('他人已占用的 id 不可复用', async () => {
    const { service } = harness([row({ id: 'c'.repeat(32), userId: other })]);
    await expect(service.create(identity, { ...draft, id: 'c'.repeat(32) })).rejects.toMatchObject({ status: 404 });
  });
});

describe('订阅修改', () => {
  test('改期到窗口外会撤回未确认提醒', async () => {
    const { service, occ } = harness();
    const { subscription: created } = await service.create(identity, draft);
    expect(occ).toHaveLength(1);
    const updated = await service.update(identity, created.id, { expectedVersion: 1, nextRenewalOn: '2027-03-01' });
    expect(updated.nextRenewalOn).toBe('2027-03-01');
    expect(updated.version).toBe(2);
    expect(occ).toHaveLength(0);
  });

  test('改期重新取日号，只改周期保留日号', async () => {
    const { service, subs } = harness([row({ nextRenewalOn: subscriptionDate('2027-01-31'), renewalDay: 31 })]);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, cycle: 'quarterly' });
    expect(subs[0]!.renewalDay).toBe(31);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 2, nextRenewalOn: '2027-02-15' });
    expect(subs[0]!.renewalDay).toBe(15);
  });

  test('把续费日改回已确认期次按冲突拒绝', async () => {
    const { service, subs } = harness([row({
      version: 2, nextRenewalOn: subscriptionDate('2027-01-03'), lastConfirmedOn: subscriptionDate('2026-12-03'),
    })]);
    await expect(service.update(identity, 'a'.repeat(32), { expectedVersion: 2, nextRenewalOn: '2026-12-03' }))
      .rejects.toMatchObject({ response: { code: ErrorCode.SUBSCRIPTION_RENEWAL_DATE_CONFLICT } });
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2027-01-03');
    expect(subs[0]!.version).toBe(2);
  });

  test('版本过期且内容不同按冲突拒绝', async () => {
    const { service } = harness([row({ version: 3 })]);
    await expect(service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' }))
      .rejects.toMatchObject({ response: { code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT } });
  });

  test('同一请求的重放直接返回当前值且不推进版本', async () => {
    const { service, subs } = harness([row()]);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' });
    expect(subs[0]!.version).toBe(2);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' });
    expect(subs[0]!.version).toBe(2);
  });

  test('确认推进版本后，旧的修改请求重放按版本冲突拒绝', async () => {
    const { service, subs } = harness([row()]);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' });
    // 确认续费只推进 version 与续费日，不写 lastWrite*；这里复现确认后的行状态。
    subs[0]!.version = 3;
    await expect(service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' }))
      .rejects.toMatchObject({ response: { code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT } });
  });

  test('停用推进版本后，旧的修改请求重放按版本冲突拒绝', async () => {
    const { service } = harness([row()]);
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' });
    await expect(service.cancel(identity, 'a'.repeat(32), 2)).resolves.toEqual({ canceled: true, version: 3 });
    await expect(service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '改名' }))
      .rejects.toMatchObject({ response: { code: ErrorCode.SUBSCRIPTION_VERSION_CONFLICT } });
  });

  test('空操作不改版本也不换提醒 ID', async () => {
    const { service, subs, occ } = harness(
      [row()],
      { occurrences: [occurrence()] },
    );
    const eventId = occ[0]!.id;
    await service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: '视频会员' });
    expect(subs[0]!.version).toBe(1);
    expect(occ[0]!.id).toBe(eventId);
  });
});

describe('停用与恢复', () => {
  test('停用撤回提醒并递增版本，重复停用保持幂等', async () => {
    const { service, subs, occ } = harness();
    const { subscription: created } = await service.create(identity, draft);
    expect(occ).toHaveLength(1);
    await expect(service.cancel(identity, created.id, 1)).resolves.toEqual({ canceled: true, version: 2 });
    expect(subs[0]!.enabled).toBe(false);
    expect(subs[0]!.canceledAt).toBeInstanceOf(Date);
    expect(occ).toHaveLength(0);
    await expect(service.cancel(identity, created.id, 1)).resolves.toEqual({ canceled: true, version: 2 });
  });

  test('恢复启用跳到今天或下一期，不补发停用期间的期次', async () => {
    const { service, subs } = harness([
      row({ enabled: false, version: 2, nextRenewalOn: subscriptionDate('2026-09-03'), renewalDay: 3 }),
    ]);
    const resumed = await service.update(identity, 'a'.repeat(32), { expectedVersion: 2, enabled: true });
    expect(resumed.nextRenewalOn).toBe('2026-12-03');
    expect(subs[0]!.enabled).toBe(true);
  });

  test('他人订阅不可读、不可改、不可停用', async () => {
    const { service } = harness([row({ userId: other })]);
    await expect(service.list(identity)).resolves.toEqual({ items: [] });
    await expect(service.update(identity, 'a'.repeat(32), { expectedVersion: 1, name: 'x' }))
      .rejects.toMatchObject({ status: 404 });
    await expect(service.cancel(identity, 'a'.repeat(32), 1)).rejects.toMatchObject({ status: 404 });
  });
});

describe('前台评估', () => {
  test('首次评估生成，重复评估不重复生成', async () => {
    const { service, occ } = harness([row()]);
    await expect(service.evaluate(identity)).resolves.toEqual({ evaluated: true, created: 1 });
    await expect(service.evaluate(identity)).resolves.toEqual({ evaluated: true, created: 0 });
    expect(occ).toHaveLength(1);
  });
});
