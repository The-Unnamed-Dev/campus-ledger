import {
  readPlannedExpenseDeletion,
  readPlannedExpenseConversion, readPlannedExpenseDraft, readPlannedExpensePatch,
} from '../../src/planned-expenses/planned-expense-input.js';
import {
  daysBetween, plannedExpenseOccurrence, plannedExpenseSourceKey, shiftBusinessDay,
} from '../../src/planned-expenses/planned-expense-reminders.js';

const id = 'a'.repeat(32);

test('计划删除只接受单个正整数版本，拒绝额外字段及越界值', () => {
  const invalid = ['1', 0, -1, 1.5, 2147483648, true].map((version) => ({ version }));
  for (const body of [null, [], {}, { version: 1, id }, ...invalid]) {
    expect(() => readPlannedExpenseDeletion(body)).toThrow();
  }
  expect(readPlannedExpenseDeletion({ version: 1 })).toBe(1);
  expect(readPlannedExpenseDeletion({ version: 2147483647 })).toBe(2147483647);
});

const valid = { id, name: '手办', amount: '299.00', plannedOn: '2026-11-28' };

describe('计划支出参数校验', () => {
  test('接受最小字段集并保留空分类与备注', () => {
    const draft = readPlannedExpenseDraft(valid);
    expect(draft).toEqual({
      id, name: '手办', amountMinor: 29_900n, plannedOn: '2026-11-28', categoryId: null, note: null,
    });
  });

  test.each([
    ['缺少 id', { ...valid, id: undefined }],
    ['id 非 32 位十六进制', { ...valid, id: 'A'.repeat(32) }],
    ['id 含非十六进制字符', { ...valid, id: 'z'.repeat(32) }],
    ['名称空白', { ...valid, name: '   ' }],
    ['名称超过 60 字', { ...valid, name: '字'.repeat(61) }],
    ['金额为 0', { ...valid, amount: '0' }],
    ['金额三位小数', { ...valid, amount: '1.234' }],
    ['金额为数字', { ...valid, amount: 1 }],
    ['日期非法', { ...valid, plannedOn: '2026-02-30' }],
    ['日期格式错误', { ...valid, plannedOn: '2026/11/28' }],
    ['未知字段', { ...valid, userId: 'someone-else' }],
  ])('拒绝 %s', (_label, body) => {
    expect(() => readPlannedExpenseDraft(body)).toThrow();
  });

  test('修改要求版本，且不接受只改计划 ID', () => {
    expect(() => readPlannedExpensePatch({ name: '改名' })).toThrow();
    expect(readPlannedExpensePatch({ version: 2, name: '改名' })).toEqual({
      version: 2, name: '改名', provided: ['name'],
    });
    expect(() => readPlannedExpensePatch({ version: 2, id })).toThrow();
  });

  test('转换允许覆盖金额与实际业务日，但不允许覆盖名称或计划日', () => {
    // Spec 13 §4.1：实际业务日字段是 occurredOn，省略时取计划日；它不修改计划行。
    expect(readPlannedExpenseConversion({ version: 1, amount: '31.00', occurredOn: '2026-11-29' }))
      .toEqual({ version: 1, amountMinor: 3_100n, occurredOn: '2026-11-29', provided: ['amount', 'occurredOn'] });
    expect(() => readPlannedExpenseConversion({ version: 1, name: '改名' })).toThrow();
    // 计划日不是转换可覆盖的字段：写成 plannedOn 属于多余字段，直接拒绝，避免静默忽略。
    expect(() => readPlannedExpenseConversion({ version: 1, plannedOn: '2026-11-29' })).toThrow();
    expect(() => readPlannedExpenseConversion({ version: 1, occurredOn: '2026-02-30' })).toThrow();
  });

  test('金额按分精确解析：最小 0.01 与单笔上限都不丢精度', () => {
    expect(readPlannedExpenseDraft({ ...valid, amount: '0.01' }).amountMinor).toBe(1n);
    expect(readPlannedExpenseDraft({ ...valid, amount: '9999999999.99' }).amountMinor).toBe(999_999_999_999n);
    // 单笔上限是 9,999,999,999.99 元，再多一分就拒绝，不做静默截断。
    expect(() => readPlannedExpenseDraft({ ...valid, amount: '10000000000.00' })).toThrow();
  });
});

describe('计划支出提醒窗口', () => {
  test('业务日偏移跨月与跨年', () => {
    expect(shiftBusinessDay('2026-11-28', 3)).toBe('2026-12-01');
    expect(shiftBusinessDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftBusinessDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(daysBetween('2026-11-26', '2026-11-29')).toBe(3);
    expect(daysBetween('2026-11-26', '2026-11-25')).toBe(-1);
  });

  test('窗口边界：提前量当天进入，超一天不进入', () => {
    const expense = { id, name: '手办', amountMinor: 29_900n, plannedOn: '2026-11-29' };
    expect(plannedExpenseOccurrence(expense, '2026-11-26', 3)).not.toBeNull();
    expect(plannedExpenseOccurrence({ ...expense, plannedOn: '2026-11-30' }, '2026-11-26', 3)).toBeNull();
  });

  test('今天与逾期使用不同文案，逾期天数取绝对值', () => {
    const base = { id, name: '手办', amountMinor: 29_900n, plannedOn: '2026-11-26' };
    expect(plannedExpenseOccurrence(base, '2026-11-26', 3)?.title).toBe('「手办」今天计划支出 ¥299.00');
    const late = plannedExpenseOccurrence({ ...base, plannedOn: '2026-11-24' }, '2026-11-26', 3);
    expect(late?.title).toBe('「手办」的计划支出已逾期 2 天');
    expect(late?.detail).toContain('2026-11-24');
  });

  test('源键按计划日区分期次，改期后不再是同一期', () => {
    expect(plannedExpenseSourceKey(id, '2026-11-28')).toBe(`planned:${id}:2026-11-28`);
    expect(plannedExpenseSourceKey(id, '2026-11-28')).not.toBe(plannedExpenseSourceKey(id, '2026-12-28'));
  });

  test('确认文案明确只结束提醒，不改计划', () => {
    const occurrence = plannedExpenseOccurrence(
      { id, name: '手办', amountMinor: 29_900n, plannedOn: '2026-11-28' }, '2026-11-26', 3);
    expect(occurrence?.detail).toContain('确认后仅结束本条提醒');
  });
});
