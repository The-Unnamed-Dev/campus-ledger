
import { describe, expect, it } from '@jest/globals';
import { parseConsent, parseOpen, parseYearGrant } from '../../src/ai/ai-input.js';
import { redactLedgerText } from '../../src/ai/ai-redaction.js';
import { selectBillDates } from '../../src/ai/ai-year-range.js';

const revision = 'a'.repeat(64);

describe('小禾出站数据', () => {
  it.each([
    ['买牛奶，付款人：张三，交易单号：TEST987654321', '买牛奶，付款人：[已遮盖]，交易单号：[已遮盖]'],
    ['交易单号=“TEST,987” 买牛奶', '交易单号=[已遮盖] 买牛奶'],
    ['付款人：[张三]；晚餐', '付款人：[已遮盖]；晚餐'],
    ['付款人：Zhang San 付款账户：6222 1234 5678 0000', '付款人：[已遮盖] 付款账户：[已遮盖]'],
    ['登录邮箱：fixture@example.test 顺手买咖啡', '登录邮箱：[已遮盖] 顺手买咖啡'],
    ['青禾便利店，付款手机号：+8613800000000', '青禾便利店，付款手机号：[已遮盖]'],
    ['点心报销寄到 fixture+food@example.test，联系 138-0000-0000', '点心报销寄到 [已遮盖]，联系 [已遮盖]'],
    ['交易单号：\r\n　TEST-ORDER-137，晚餐', '交易单号：\r\n　[已遮盖]，晚餐'],
    [String.raw`登录令牌："TEST\"TOKEN"，晚餐`, '登录令牌：[已遮盖]，晚餐'],
    ['报销记录 Authorization: Bearer fixture-opaque-token，晚餐', '报销记录 Authorization: Bearer [已遮盖]，晚餐'],
    ['authorization：\tBEARER \tAbC._~+/-09==，晚餐', 'authorization：\tBEARER \t[已遮盖]，晚餐'],
    ['{"Authorization": "Bearer fixture-opaque-token"}，晚餐', '{"Authorization": "Bearer [已遮盖]"}，晚餐'],
    ['配送-13800000000，邮箱 o\'neil@example.test', '配送-[已遮盖]，邮箱 [已遮盖]'],
    ['退款：1234567890123456789012，商户仍在', '退款：[已遮盖]，商户仍在'],
    ['青禾便利店，本月加餐 ¥18.00', '青禾便利店，本月加餐 ¥18.00'],
    ['手机：样机，商品编号 ABC13800000000', '手机：样机，商品编号 ABC13800000000'],
    ['张三', '张三'],
    [null, null],
  ])('遮盖有明确信息的字段 %s', (source, expected) => {
    expect(redactLedgerText(source)).toBe(expected);
  });

  it('先遮盖完整的标注字段，内部标识不会截断引号里的值', () => {
    const id = 'abcdef0123456789'.repeat(2);
    expect(redactLedgerText(`交易单号：“${id}-TEST,137”，晚餐，账目 ${id}`, [id]))
      .toBe('交易单号：[已遮盖]，晚餐，账目 [已遮盖]');
    expect(redactLedgerText(`Authorization: Bearer prefix-${id}-suffix，晚餐`, [id]))
      .toBe('Authorization: Bearer [已遮盖]，晚餐');
  });

  it('完整年度合并连续查询段，区分另行授权的年份和中间间隔', () => {
    expect(selectBillDates([2023, 2025, 2026])).toEqual({
      years: [2023, 2025, 2026],
      ranges: [
        { startOn: '2023-01-01', endOn: '2023-12-31' },
        { startOn: '2025-01-01', endOn: '2026-12-31' },
      ],
      dateRange: null,
    });
  });

  it('缩小时准确列出跨界年份，覆盖闰日和账本支持的最后一天', () => {
    expect(selectBillDates([2026], { startOn: '2024-02-29', endOn: '2026-01-01' }).years).toEqual([2024, 2025, 2026]);
    expect(selectBillDates([9999]).ranges).toEqual([{ startOn: '9999-01-01', endOn: '9999-12-31' }]);
    expect(() => selectBillDates([2026], { startOn: '2026-02-29', endOn: '2026-12-31' })).toThrow();
    expect(() => selectBillDates([2026], { startOn: '2026-09-01', endOn: '2026-01-01' })).toThrow();
    expect(() => selectBillDates([2026], { startOn: '2026-11-01\n', endOn: '2026-11-20' })).toThrow();
  });
});

describe('小禾授权入参', () => {
  it('仅接受明确授权动作和完整年份', () => {
    expect(parseConsent({ revision, granted: false })).toEqual({ revision, granted: false });
    expect(parseConsent({ revision, granted: true, extended: true })).toEqual({ revision, granted: true, extended: true });
    expect(() => parseConsent({ revision, granted: false, extended: true })).toThrow();
    expect(() => parseConsent({ revision, granted: true, extended: false })).toThrow();
    expect(parseOpen({ revision, consentRevision: revision })).toEqual({ revision, consentRevision: revision });
    expect(parseYearGrant({ revision, years: [2025, 2024] }).years).toEqual([2024, 2025]);
    expect(() => parseConsent({ revision, granted: true, userId: 'someone' })).toThrow();
    expect(() => parseConsent({ revision: revision + '\n', granted: true })).toThrow();
    expect(() => parseConsent({ revision, granted: 'true' })).toThrow();
    for (const years of [[], [2025, 2025], ['2025'], [2025.5], [999], [10000]]) {
      expect(() => parseYearGrant({ revision, years })).toThrow();
    }
  });
});
