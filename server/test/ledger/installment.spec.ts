import { fingerprintInstallment } from '../../src/ledger/ledger-idempotency.js';
import { legacyInstallmentPlan, planInstallment } from '../../src/ledger/installment.js';

const body = { totalAmount: '100.00', periodCount: 7, firstOccurredOn: '2027-01-31' };

describe('分期金额与业务日期', () => {
  it.each([
    ['100.00', 7, 1432n, 1428n],
    ['1.00', 36, 30n, 2n],
    ['0.02', 2, 1n, 1n],
    ['9999999999.99', 36, 27777777804n, 27777777777n],
  ])('%s 元分 %d 期，整数分守恒且尾差归首期', (totalAmount, periodCount, first, rest) => {
    const plan = planInstallment({ ...body, totalAmount, periodCount });
    expect(plan.periods.map(period => period.amountMinor)).toEqual([first, ...Array(periodCount - 1).fill(rest)]);
    expect(plan.periods.reduce((sum, period) => sum + period.amountMinor, 0n)).toBe(plan.original.amountMinor);
  });

  it('保留首期日期，后续从跨年和闰月的 1 日入账', () => {
    const plan = planInstallment({ ...body, firstOccurredOn: '2027-12-31', periodCount: 5 });
    expect(plan.periods.map(period => period.occurredOn)).toEqual([
      '2027-12-31', '2028-01-01', '2028-02-01', '2028-03-01', '2028-04-01',
    ]);
    expect(planInstallment(body).periods.slice(0, 3).map(period => period.occurredOn)).toEqual([
      '2027-01-31', '2027-02-01', '2027-03-01',
    ]);
    expect(planInstallment({ ...body, firstOccurredOn: '2028-02-29', periodCount: 2 })
      .periods.map(period => period.occurredOn)).toEqual(['2028-02-29', '2028-03-01']);
  });

  it('保留旧版指纹和短月排期以确认已提交请求', () => {
    const plan = planInstallment({ ...body, firstOccurredOn: '2027-12-31', periodCount: 4 });
    const legacy = legacyInstallmentPlan(plan);
    expect(legacy.algorithmVersion).toBe(1);
    expect(legacy.periods.map(period => period.occurredOn)).toEqual([
      '2027-12-31', '2028-01-31', '2028-02-29', '2028-03-31',
    ]);
    expect(fingerprintInstallment(legacy)).not.toBe(fingerprintInstallment(plan));
  });

  it.each([null, 0, 1, -1, 37, 2.5, '2', undefined])('拒绝非法期数 %s', periodCount => {
    expect(() => planInstallment({ ...body, periodCount })).toThrow();
  });

  it.each([
    [{ totalAmount: '0.01' }, 'INVALID_AMOUNT'],
    [{ totalAmount: '10000000000.00' }, 'INVALID_AMOUNT'],
    [{ totalAmount: '1.001' }, 'INVALID_AMOUNT'],
    [{ firstOccurredOn: '9999-11-15' }, 'INVALID_BUSINESS_DATE'],
    [{ firstOccurredOn: '2027-02-29' }, 'INVALID_BUSINESS_DATE'],
    [{ firstOccurredOn: null }, 'INVALID_BUSINESS_DATE'],
    [{ firstOccurredOn: undefined }, 'INVALID_BUSINESS_DATE'],
    [{ direction: 'income' }, 'INVALID_REQUEST'],
    [{ merchant: null }, 'INVALID_REQUEST'],
    [{ scene: null }, 'INVALID_REQUEST'],
  ])('拒绝非法输入 %j', (changes, code) => {
    expect(() => planInstallment({ ...body, ...changes })).toThrow(expect.objectContaining({
      response: expect.objectContaining({ code }),
    }));
  });

  it('指纹由原请求的规范化语义决定', () => {
    const fingerprint = fingerprintInstallment(planInstallment(body));
    expect(fingerprint).toBe(fingerprintInstallment(planInstallment({ ...body, totalAmount: '100', note: '' })));
    expect(fingerprint).not.toBe(fingerprintInstallment(planInstallment({ ...body, periodCount: 6 })));
    expect(fingerprint).not.toBe(fingerprintInstallment(planInstallment({ ...body, note: '笔记本' })));
  });
});
