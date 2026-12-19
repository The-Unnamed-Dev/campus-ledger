import {
  readSubscriptionDeletion,
  readSubscriptionDraft, readSubscriptionPatch, readSubscriptionVersion,
} from '../../src/subscriptions/subscription-input.js';

const id = 'a'.repeat(32);

test('订阅删除只接受单个正整数版本，拒绝额外字段及越界值', () => {
  const invalid = ['1', 0, -1, 1.5, 2147483648, true].map((version) => ({ version }));
  for (const body of [null, [], {}, { version: 1, id }, ...invalid]) {
    expect(() => readSubscriptionDeletion(body)).toThrow();
  }
  expect(readSubscriptionDeletion({ version: 1 })).toBe(1);
  expect(readSubscriptionDeletion({ version: 2147483647 })).toBe(2147483647);
});

const valid = {
  id, name: '视频会员', amount: '25.00', cycle: 'monthly', nextRenewalOn: '2026-12-01',
};

describe('订阅参数校验', () => {
  test('接受完整草稿并保留可选字段', () => {
    expect(readSubscriptionDraft({ ...valid, leadDays: 5, note: '  家庭版  ' })).toEqual({
      id, name: '视频会员', amountMinor: 2500n, cycle: 'monthly', nextRenewalOn: '2026-12-01',
      leadDays: 5, note: '家庭版',
    });
  });

  test('未提供可选字段时提前量为空、备注为空', () => {
    const draft = readSubscriptionDraft({ id, name: '云盘', amount: '9.9', cycle: 'yearly', nextRenewalOn: '2027-01-31' });
    expect(draft.leadDays).toBeNull();
    expect(draft.note).toBeNull();
    expect(draft.id).toBe(id);
    expect(draft.amountMinor).toBe(990n);
  });

  test.each([
    ['空名称', { ...valid, name: '   ' }],
    ['名称过长', { ...valid, name: 'a'.repeat(61) }],
    ['金额为零', { ...valid, amount: '0.00' }],
    ['金额超上限', { ...valid, amount: '10000000000.00' }],
    ['金额三位小数', { ...valid, amount: '1.234' }],
    ['金额为数字', { ...valid, amount: 25 }],
    ['未知周期', { ...valid, cycle: 'weekly' }],
    ['假日期', { ...valid, nextRenewalOn: '2026-02-30' }],
    ['日期格式错误', { ...valid, nextRenewalOn: '2026/12/01' }],
    ['提前量为负', { ...valid, leadDays: -1 }],
    ['提前量超上限', { ...valid, leadDays: 31 }],
    ['提前量非整数', { ...valid, leadDays: 1.5 }],
    ['备注过长', { ...valid, note: 'a'.repeat(121) }],
    ['未知字段', { ...valid, userId: 'b'.repeat(32) }],
    ['缺少必填', { name: 'x', amount: '1.00', cycle: 'monthly' }],
    ['缺少 id', { ...valid, id: undefined }],
    ['id 非字符串', { ...valid, id: 12 }],
    ['非法 id', { ...valid, id: 'A'.repeat(32) }],
  ])('拒绝%s', (_label, body) => {
    expect(() => readSubscriptionDraft(body)).toThrow();
  });

  test('提前量允许显式 null 与 0', () => {
    expect(readSubscriptionDraft({ ...valid, leadDays: null }).leadDays).toBeNull();
    expect(readSubscriptionDraft({ ...valid, leadDays: 0 }).leadDays).toBe(0);
  });

  test('修改必须带版本且至少一个字段', () => {
    expect(readSubscriptionPatch({ version: 1, name: '改名' })).toEqual({ expectedVersion: 1, name: '改名' });
    expect(readSubscriptionPatch({ version: 1, leadDays: null })).toEqual({ expectedVersion: 1, leadDays: null });
    expect(() => readSubscriptionPatch({ name: '改名' })).toThrow();
    expect(() => readSubscriptionPatch({ version: 1 })).toThrow();
    expect(() => readSubscriptionPatch({ version: -1, name: 'x' })).toThrow();
    expect(() => readSubscriptionPatch({ version: 1, enabled: 'yes' })).toThrow();
  });

  test('停用版本头只接受正整数文本', () => {
    expect(readSubscriptionVersion('3')).toBe(3);
    expect(readSubscriptionVersion(['4'])).toBe(4);
    expect(() => readSubscriptionVersion(undefined)).toThrow();
    expect(() => readSubscriptionVersion('0')).toThrow();
    expect(() => readSubscriptionVersion('1.5')).toThrow();
    expect(() => readSubscriptionVersion('abc')).toThrow();
  });
});
