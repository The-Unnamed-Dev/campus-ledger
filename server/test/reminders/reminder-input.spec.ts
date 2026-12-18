import {
  DEFAULT_REMINDER_PREFERENCES, enabledBudgetPercentages, readConfirmation, readDeferral,
  readPreferences, readReminderGroup,
} from '../../src/reminders/reminder-input.js';

describe('提醒参数校验', () => {
  test.each([0, -1, 10001, 80.5, '120', true])('拒绝非法预算阈值 %p', (customBudgetPercent) => {
    expect(() => readPreferences({ ...DEFAULT_REMINDER_PREFERENCES, customBudgetPercent })).toThrow();
  });

  test.each([1, 120, 10000])('支持整数阈值 %p', (customBudgetPercent) => {
    const preferences = readPreferences({ ...DEFAULT_REMINDER_PREFERENCES, customBudgetPercent });
    expect(enabledBudgetPercentages(preferences)).toEqual([80, 100, customBudgetPercent]);
  });

  test.each([80, 100, null])('保留两个预设阈值并去重 %p', (customBudgetPercent) => {
    const preferences = readPreferences({ ...DEFAULT_REMINDER_PREFERENCES, customBudgetPercent });
    expect(enabledBudgetPercentages(preferences)).toEqual([80, 100]);
  });

  test('拒绝客户端提供账号、缺字段或布尔值转换', () => {
    expect(() => readPreferences({ ...DEFAULT_REMINDER_PREFERENCES, userId: 'different-owner' })).toThrow();
    expect(() => readPreferences({ budgetEnabled: true })).toThrow();
    expect(() => readPreferences({ ...DEFAULT_REMINDER_PREFERENCES, budgetEnabled: 'false' })).toThrow();
  });

  test('区分周预算与月预算，拒绝未知分组', () => {
    expect(readReminderGroup('week_budget')).toBe('week_budget');
    expect(readReminderGroup('month_budget')).toBe('month_budget');
    expect(() => readReminderGroup('budget')).toThrow();
  });

  test('确认只接受非空、无重复的事件快照', () => {
    const ids = ['a'.repeat(32), 'b'.repeat(32)];
    expect(readConfirmation({ ids })).toEqual(ids);
    expect(() => readConfirmation({ ids: [] })).toThrow();
    expect(() => readConfirmation({ ids: [ids[0], ids[0]] })).toThrow();
    expect(() => readConfirmation({ ids: [ids[0] + '\n'] })).toThrow();
    const largeGroup = Array.from({ length: 501 }, (_, index) => index.toString(16).padStart(32, '0'));
    expect(readConfirmation({ ids: largeGroup.slice(0, 500) })).toHaveLength(500);
    expect(() => readConfirmation({ ids: largeGroup })).toThrow();
  });

  test('关闭日期需要合法的完整自然日，支持省略或校验条目 ID 列表', () => {
    const legacy = readDeferral({ businessDay: '2028-02-29' });
    expect(legacy).toEqual({ businessDay: '2028-02-29' });
    expect('ids' in legacy).toBe(false);

    const ids = ['a'.repeat(32), 'b'.repeat(32)];
    expect(readDeferral({ businessDay: '2028-02-29', ids })).toEqual({ businessDay: '2028-02-29', ids });

    const maxIds = Array.from({ length: 500 }, (_, index) => index.toString(16).padStart(32, '0'));
    expect(readDeferral({ businessDay: '2028-02-29', ids: maxIds }).ids).toHaveLength(500);

    const overIds = Array.from({ length: 501 }, (_, index) => index.toString(16).padStart(32, '0'));
    expect(() => readDeferral({ ids })).toThrow();
    expect(() => readDeferral({ businessDay: null, ids })).toThrow();
    expect(() => readDeferral({ businessDay: '2026-02-29' })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29\n' })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: [] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: null })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: [ids[0], ids[0]] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: ['invalid'] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: ['A'.repeat(32)] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: ['0'.repeat(33)] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: [1] })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids: overIds })).toThrow();
    expect(() => readDeferral({ businessDay: '2028-02-29', ids, extra: true })).toThrow();
  });
});
