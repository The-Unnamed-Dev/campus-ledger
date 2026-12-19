import {
  advanceConfirmedOccurrences, advanceRenewalOn, evaluateSubscriptionReminders, formatSubscriptionDate,
  newSubscriptionEventId, RenewalDateOutOfRange, renewalReminderDue, resumeRenewalOn,
  revokeInheritedOutsideWindow, shiftBusinessDay, subscriptionDate,
} from '../../src/subscriptions/subscription-reminders.js';
import { createStore, type OccurrenceRow, type SubRow } from './fake-store.js';

const userId = 'u'.repeat(32);
const otherUser = 'v'.repeat(32);

function subscription(overrides: Partial<SubRow> = {}): SubRow {
  return {
    id: 'a'.repeat(32), userId, name: '视频会员', amountMinor: 2500n, cycle: 'monthly',
    nextRenewalOn: subscriptionDate('2026-12-01'), renewalDay: 1, leadDays: null, note: null,
    enabled: true, version: 1, canceledAt: null, deletedAt: null, lastConfirmedOn: null, createRequestHash: null,
    createSnapshot: null, lastWriteVersion: null, lastWriteHash: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

function occurrence(overrides: Partial<OccurrenceRow> = {}): OccurrenceRow {
  return {
    id: 'e'.repeat(12) + '7' + 'f'.repeat(19), userId, subscriptionId: 'a'.repeat(32),
    periodOn: subscriptionDate('2026-12-01'), title: '视频会员 将于 2026-12-01 续费',
    detail: '每期 25.00 元。确认后按周期顺延到下一期。', confirmedAt: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'), ...overrides,
  };
}

describe('续费日推进', () => {
  test.each([
    ['monthly', '2026-01-31', 31, '2026-02-28'],
    ['monthly', '2028-01-31', 31, '2028-02-29'],
    // Saved day-of-month keeps the anchor: after February it returns to the 31st, not the 28th.
    ['monthly', '2026-02-28', 31, '2026-03-31'],
    ['monthly', '2026-12-15', 15, '2027-01-15'],
    ['quarterly', '2026-11-30', 30, '2027-02-28'],
    ['quarterly', '2026-02-28', 31, '2026-05-31'],
    ['yearly', '2028-02-29', 29, '2029-02-28'],
    // The leap day comes back in the next leap year.
    ['yearly', '2029-02-28', 29, '2030-02-28'],
    ['yearly', '2031-02-28', 29, '2032-02-29'],
    ['yearly', '2026-07-04', 4, '2027-07-04'],
  ] as const)('%s: %s (日号 %i) → %s', (cycle, from, day, to) => {
    expect(advanceRenewalOn(from, cycle, day)).toBe(to);
  });

  test('没有日号时按当前日期推进', () => {
    expect(advanceRenewalOn('2026-01-31', 'monthly', null)).toBe('2026-02-28');
  });

  test('越过 9999 年报错而不是回绕', () => {
    expect(() => advanceRenewalOn('9999-12-01', 'monthly', 1)).toThrow(RenewalDateOutOfRange);
  });
});

describe('续费事件标识', () => {
  test('32 位小写十六进制，第 13 位固定为 7', () => {
    for (let index = 0; index < 200; index += 1) {
      const id = newSubscriptionEventId();
      expect(id).toMatch(/^[a-f0-9]{32}$/);
      expect(id[12]).toBe('7');
    }
  });
});

describe('提醒窗口', () => {
  test('按北京业务日平移且跨月跨年正确', () => {
    expect(shiftBusinessDay('2026-12-30', 3)).toBe('2027-01-02');
    expect(shiftBusinessDay('2028-02-28', 1)).toBe('2028-02-29');
    expect(shiftBusinessDay('2026-03-01', -1)).toBe('2026-02-28');
  });

  test('窗口首日与逾期都算到期，窗口前一天不算', () => {
    expect(renewalReminderDue(subscriptionDate('2026-12-04'), 3, '2026-12-01')).toBe(true);
    expect(renewalReminderDue(subscriptionDate('2026-12-05'), 3, '2026-12-01')).toBe(false);
    expect(renewalReminderDue(subscriptionDate('2026-11-20'), 3, '2026-12-01')).toBe(true);
    expect(renewalReminderDue(subscriptionDate('2026-12-01'), 0, '2026-12-01')).toBe(true);
    expect(renewalReminderDue(subscriptionDate('2026-12-02'), 0, '2026-12-01')).toBe(false);
  });
});

describe('续费提醒生成', () => {
  test('窗口内生成一次，重复调用不新增且不换 ID', async () => {
    const { tx, occ } = createStore({ subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-03'), renewalDay: 3 })] });
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(1);
    const firstId = occ[0]!.id;
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(0);
    expect(occ).toHaveLength(1);
    expect(occ[0]!.id).toBe(firstId);
    expect(occ[0]!.title).toContain('2026-12-03');
  });

  test('逾期后同一期次保留 ID，文案随业务日更新', async () => {
    const { tx, occ } = createStore({ subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-11-29'), renewalDay: 29 })] });
    await evaluateSubscriptionReminders(tx, { userId, today: '2026-11-28' });
    expect(occ[0]!.title).toContain('将于 2026-11-29 续费');
    await evaluateSubscriptionReminders(tx, { userId, today: '2026-12-02' });
    expect(occ).toHaveLength(1);
    expect(occ[0]!.title).toContain('续费已逾期 3 天');
  });

  test('订阅自身的提前量覆盖账号默认值', async () => {
    const { tx, occ } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-08'), renewalDay: 8, leadDays: 7 })],
      preferences: { subscriptionEnabled: true, subscriptionLeadDays: 3 },
    });
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(1);
    expect(occ).toHaveLength(1);
  });

  test('账号开关关闭时不生成', async () => {
    const { tx, occ } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-03'), renewalDay: 3 })],
      preferences: { subscriptionEnabled: false, subscriptionLeadDays: 3 },
    });
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(0);
    expect(occ).toHaveLength(0);
  });

  test('停用的订阅不生成', async () => {
    const { tx, occ } = createStore({ subscriptions: [subscription({ enabled: false })] });
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(0);
    expect(occ).toHaveLength(0);
  });

  test('普通金额与大额订阅同样生成', async () => {
    const { tx, occ } = createStore({
      subscriptions: [
        subscription({ id: 'a'.repeat(32), nextRenewalOn: subscriptionDate('2026-12-02'), renewalDay: 2, amountMinor: 1500n }),
        subscription({ id: 'b'.repeat(32), nextRenewalOn: subscriptionDate('2026-12-03'), renewalDay: 3, amountMinor: 29_900n }),
      ],
    });
    await expect(evaluateSubscriptionReminders(tx, { userId, today: '2026-12-01' })).resolves.toBe(2);
    expect(occ.map((row) => row.subscriptionId)).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
  });
});

describe('确认后推进续费日', () => {
  test('推进一个周期、记录已确认期并递增版本', async () => {
    const { tx, subs, occ } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-01'), renewalDay: 1 })],
      occurrences: [occurrence({ confirmedAt: new Date('2026-12-01T02:00:00.000Z') })],
    });
    await expect(advanceConfirmedOccurrences(tx, {
      userId, occurrences: [{ subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-12-01') }],
      today: '2026-12-01', now: new Date('2026-12-01T02:00:00.000Z'),
    })).resolves.toBe(1);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2027-01-01');
    expect(formatSubscriptionDate(subs[0]!.lastConfirmedOn!)).toBe('2026-12-01');
    expect(subs[0]!.version).toBe(2);
    // Next period is outside the window, so nothing new is queued.
    expect(occ).toHaveLength(1);
  });

  test('确认后下一期仍在窗口内时立即入队，且使用新 ID', async () => {
    const { tx, subs } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-05'), renewalDay: 5, cycle: 'quarterly' })],
      occurrences: [occurrence({ periodOn: subscriptionDate('2026-12-05'), confirmedAt: new Date('2026-12-05T02:00:00.000Z') })],
    });
    await advanceConfirmedOccurrences(tx, {
      userId, occurrences: [{ subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-12-05') }],
      today: '2026-12-05', now: new Date('2026-12-05T02:00:00.000Z'),
    });
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2027-03-05');
  });

  test('过期的快照不推进', async () => {
    const { tx, subs } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-01'), renewalDay: 1 })],
    });
    await expect(advanceConfirmedOccurrences(tx, {
      userId, occurrences: [{ subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-11-01') }],
      today: '2026-12-01', now: new Date('2026-12-01T02:00:00.000Z'),
    })).resolves.toBe(0);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2026-12-01');
  });

  test('他人订阅不推进', async () => {
    const { tx, subs } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('2026-12-01'), renewalDay: 1 })],
    });
    await expect(advanceConfirmedOccurrences(tx, {
      userId: otherUser, occurrences: [{ subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-12-01') }],
      today: '2026-12-01', now: new Date('2026-12-01T02:00:00.000Z'),
    })).resolves.toBe(0);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('2026-12-01');
  });

  test('日期上限处确认后停用并保留该期', async () => {
    const { tx, subs } = createStore({
      subscriptions: [subscription({ nextRenewalOn: subscriptionDate('9999-12-01'), renewalDay: 1 })],
    });
    await advanceConfirmedOccurrences(tx, {
      userId, occurrences: [{ subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('9999-12-01') }],
      today: '9999-12-01', now: new Date('9999-12-01T02:00:00.000Z'),
    });
    expect(subs[0]!.enabled).toBe(false);
    expect(formatSubscriptionDate(subs[0]!.nextRenewalOn)).toBe('9999-12-01');
    expect(formatSubscriptionDate(subs[0]!.lastConfirmedOn!)).toBe('9999-12-01');
  });
});

describe('默认提前量缩短', () => {
  test('只撤回继承默认值且落在新窗口外的条目', async () => {
    const { tx, occ } = createStore({
      subscriptions: [
        subscription({ id: 'a'.repeat(32), leadDays: null, nextRenewalOn: subscriptionDate('2026-12-08'), renewalDay: 8 }),
        subscription({ id: 'b'.repeat(32), leadDays: 10, nextRenewalOn: subscriptionDate('2026-12-08'), renewalDay: 8 }),
      ],
      occurrences: [
        occurrence({ id: '1'.repeat(12) + '7' + '0'.repeat(19), subscriptionId: 'a'.repeat(32), periodOn: subscriptionDate('2026-12-08') }),
        occurrence({ id: '2'.repeat(12) + '7' + '0'.repeat(19), subscriptionId: 'b'.repeat(32), periodOn: subscriptionDate('2026-12-08') }),
      ],
    });
    await expect(revokeInheritedOutsideWindow(tx, { userId, today: '2026-12-01', leadDays: 3 })).resolves.toBe(1);
    expect(occ.map((row) => row.subscriptionId)).toEqual(['b'.repeat(32)]);
  });
});

describe('恢复启用的起始期', () => {
  test('跳过已过去的期次，落在今天', () => {
    expect(resumeRenewalOn('2026-09-01', 'monthly', 1, '2026-12-01', null)).toBe('2026-12-01');
  });

  test('跳过已确认期次', () => {
    expect(resumeRenewalOn('2026-10-01', 'monthly', 1, '2026-12-01', '2026-12-01')).toBe('2027-01-01');
  });

  test('保留日号推进', () => {
    expect(resumeRenewalOn('2026-01-31', 'monthly', 31, '2026-03-01', null)).toBe('2026-03-31');
  });

  test('长期停用仍有合法下一期，不因步数上限误判冲突', () => {
    // 停用了近两百年，只要目标期次仍可表示，就应直接落在今天，而不是耗尽步数后抛错。
    expect(resumeRenewalOn('1826-01-01', 'monthly', 1, '2026-12-01', null)).toBe('2026-12-01');
  });

  test('推进越过 9999 年才报不可表示，而非中途冲突', () => {
    expect(() => resumeRenewalOn('9999-12-01', 'yearly', 1, '9999-12-31', null))
      .toThrow(RenewalDateOutOfRange);
  });
});
