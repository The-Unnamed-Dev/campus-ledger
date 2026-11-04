import { LedgerValueError } from '../../src/ledger/ledger-value.error.js';
import { MAX_ENTRY_AMOUNT_MINOR, formatMinorAmount, parseEntryAmount } from '../../src/ledger/money.js';

describe('记账金额', () => {
  it.each([
    ['0.01', 1n],
    ['1', 100n],
    ['12.3', 1230n],
    ['12.30', 1230n],
    ['9999999999.99', MAX_ENTRY_AMOUNT_MINOR],
  ])('将合法元字符串 %s 精确转换为整数分', (input, expected) => {
    expect(parseEntryAmount(input)).toBe(expected);
  });

  it.each([
    1, null, undefined, '', '0', '0.0', '0.00', '-1.00', '+1.00', '01.00', '.50', '1.',
    '1.000', '1e2', '1,000.00', ' 1.00 ', '１.00', 'NaN', 'Infinity', '10000000000.00',
  ])('拒绝非字符串、零、非规范、超精度或越界金额：%p', (input) => {
    expect(() => parseEntryAmount(input)).toThrow(expect.objectContaining<Partial<LedgerValueError>>({
      code: 'INVALID_AMOUNT',
    }));
  });

  it('有界拒绝超长金额字符串', () => {
    expect(() => parseEntryAmount('9'.repeat(100_000))).toThrow(
      expect.objectContaining<Partial<LedgerValueError>>({ code: 'INVALID_AMOUNT' }),
    );
  });

  it.each([
    [0n, '0.00'], [1n, '0.01'], [1230n, '12.30'], [MAX_ENTRY_AMOUNT_MINOR, '9999999999.99'],
    [-1n, '-0.01'], [-1230n, '-12.30'],
  ])('将整数分 %s 无损格式化为两位小数', (input, expected) => {
    expect(formatMinorAmount(input)).toBe(expected);
  });
});
