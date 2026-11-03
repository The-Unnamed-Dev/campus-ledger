import { businessMonthBounds, parseBusinessDate } from '../../src/ledger/business-date.js';
import { LedgerValueError } from '../../src/ledger/ledger-value.error.js';

describe('记账业务日期', () => {
  it.each(['1000-01-01', '2000-02-29', '2026-11-03', '9999-12-31'])('接受并原样返回真实日期 %s', (input) => {
    expect(parseBusinessDate(input)).toBe(input);
  });

  it.each([
    null, 20261103, '', '0999-12-31', '10000-01-01', '2026-1-01', '2026-01-1',
    '2026-00-01', '2026-13-01', '2026-04-31', '2026-02-29', '1900-02-29',
    '2026-01-00', '2026-01-32', '2026-11-03T00:00:00Z', ' 2026-11-03 ',
  ])('拒绝格式、范围或公历不合法的日期：%p', (input) => {
    expect(() => parseBusinessDate(input)).toThrow(expect.objectContaining<Partial<LedgerValueError>>({
      code: 'INVALID_BUSINESS_DATE',
    }));
  });

  it.each([
    ['2026-11', { start: '2026-11-01', endExclusive: '2026-12-01' }],
    ['2026-12', { start: '2026-12-01', endExclusive: '2027-01-01' }],
    ['9999-12', { start: '9999-12-01', endInclusive: '9999-12-31' }],
  ])('生成月筛选 %s 的有界边界且不构造越界日期', (input, expected) => {
    expect(businessMonthBounds(input)).toEqual(expected);
  });

  it.each(['0999-12', '10000-01', '2026-00', '2026-13', '2026-1', ' 2026-01 '])('拒绝越界或非规范月筛选：%s', (input) => {
    expect(() => businessMonthBounds(input)).toThrow(expect.objectContaining<Partial<LedgerValueError>>({
      code: 'INVALID_BUSINESS_DATE',
    }));
  });
});
