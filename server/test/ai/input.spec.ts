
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
    ['退款：1234567890123456789012，商户仍在', '退款：[已遮盖]，商户仍在'],
    ['青禾便利店，本月加餐 ¥18.00', '青禾便利店，本月加餐 ¥18.00'],
    ['张三', '张三'],
    [null, null],
  ])('遮盖有明确信息的字段 %s', (source, expected) => {
    expect(redactLedgerText(source)).toBe(expected);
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
