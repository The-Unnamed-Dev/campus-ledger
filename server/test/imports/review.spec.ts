import {
  canonicalCorrections, markDuplicates, parseCorrections, reviewOf, reviewView, sourceKeyOf, stagedTransactionId,
  type ReviewState, type StagedPreview,
} from '../../src/imports/import-review.js';

const source = { sheet: '微信支付账单明细', row: 18 };
const normalized = (over: Partial<NonNullable<StagedPreview['normalized']>> = {}): NonNullable<StagedPreview['normalized']> => ({
  occurredAt: '2026-01-02T12:30:45+08:00', occurredOn: '2026-01-02', direction: 'expense', amountMinor: '1230',
  refundAmountMinor: null, transactionType: '商户消费', status: '支付成功', merchant: '示例商户', product: '午餐', remark: null,
  note: '午餐', paymentMethod: '零钱', transactionId: 'T-1', merchantOrderId: null, ...over,
});
const ready = (): StagedPreview => ({ kind: 'ready', source, normalized: normalized(), problems: [], sourceFields: null, sourceTime: null });
const neutral = (): StagedPreview => ({ kind: 'needs_confirmation', source, normalized: normalized({ direction: null, transactionType: '零钱提现' }),
  problems: [{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }], sourceFields: null, sourceTime: null });
const refund = (): StagedPreview => ({ kind: 'needs_confirmation', source,
  normalized: normalized({ direction: 'income', transactionType: '商户消费-退款', status: '已全额退款' }),
  problems: [{ code: 'REFUND_CONFIRMATION_REQUIRED' }], sourceFields: null, sourceTime: null });
const invalid = (problems: StagedPreview['problems'] = [{ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F18' }]): StagedPreview => ({
  kind: 'invalid', source, normalized: null, problems, sourceFields: { amount: '0.001', transactionId: ' T-9 ', merchant: '商户' },
  sourceTime: '2026-01-02T12:30:45+08:00' });
const state = (data: StagedPreview, over: Partial<ReviewState> = {}): ReviewState => ({ data, sourceKey: sourceKeyOf('T-1'),
  duplicate: null, duplicateOf: null, duplicateOverride: false, decision: null, corrections: null, ...over });
const ALL = { amountMinor: '100', direction: 'expense' as const, occurredOn: '2026-01-02', merchant: null, note: null };

describe('来源身份', () => {
  it('来源摘要稳定、版本化且不同单号不同', () => {
    expect(sourceKeyOf('T-1')).toBe(sourceKeyOf('T-1'));
    expect(sourceKeyOf('T-1')).not.toBe(sourceKeyOf('T-2'));
    expect(sourceKeyOf('T-1')).toMatch(/^[a-f0-9]{64}$/);
  });
  it('正常行用解析单号；异常行仅在单号未被标记为问题时使用来源字段', () => {
    expect(stagedTransactionId(ready())).toBe('T-1');
    expect(stagedTransactionId(invalid())).toBe('T-9');
    expect(stagedTransactionId(invalid([{ code: 'INVALID_TRANSACTION_ID', field: 'transactionId', cell: 'I18' }]))).toBeNull();
    for (const bad of ['', '/', 'a b', 'x'.repeat(129), 'a\u0085b']) {
      expect(stagedTransactionId({ ...invalid(), sourceFields: { transactionId: bad } })).toBeNull();
    }
    expect(stagedTransactionId({ ...invalid(), sourceFields: {} })).toBeNull();
  });
});

describe('判重标记', () => {
  it('文件内首行为候选，后续同单号标记 in_file 并指向首行；无身份不参与', () => {
    const [a, b] = [sourceKeyOf('A'), sourceKeyOf('B')];
    expect(markDuplicates([a, b, a, null, null, a], new Set())).toEqual([
      { duplicate: null, duplicateOf: null }, { duplicate: null, duplicateOf: null }, { duplicate: 'in_file', duplicateOf: 0 },
      { duplicate: null, duplicateOf: null }, { duplicate: null, duplicateOf: null }, { duplicate: 'in_file', duplicateOf: 0 },
    ]);
  });
  it('本人历史证据优先作为原因，同文件后续行仍记录首行', () => {
    const a = sourceKeyOf('A');
    expect(markDuplicates([a, a], new Set([a]))).toEqual([
      { duplicate: 'history', duplicateOf: null }, { duplicate: 'history', duplicateOf: 0 }]);
  });
});

describe('默认决策与可入账资格', () => {
  it.each([
    ['正常', ready(), {}, 'include', true, [], 'include'],
    ['正常但重复', ready(), { duplicate: 'in_file' }, 'skip', false, ['DUPLICATE_NOT_OVERRIDDEN'], 'pendingDuplicate'],
    ['历史重复已覆盖', ready(), { duplicate: 'history', duplicateOverride: true }, 'skip', true, [], 'pendingDuplicate'],
    ['中性未选方向', neutral(), {}, 'skip', false, ['DIRECTION_REQUIRED'], 'pendingConfirmation'],
    ['中性已选方向', neutral(), { corrections: { direction: 'income' } }, 'skip', true, [], 'pendingConfirmation'],
    ['退款未选', refund(), {}, 'skip', false, ['DIRECTION_REQUIRED', 'AMOUNT_REQUIRED'], 'pendingConfirmation'],
    ['退款解析方向不算用户选择', refund(), { corrections: { amountMinor: '100' } }, 'skip', false, ['DIRECTION_REQUIRED'], 'pendingConfirmation'],
    ['退款显式方向和金额', refund(), { corrections: { amountMinor: '100', direction: 'income' } }, 'skip', true, [], 'pendingConfirmation'],
    ['异常未修正', invalid(), {}, 'skip', false, ['CORRECTION_REQUIRED'], 'pendingInvalid'],
    ['异常部分修正', invalid(), { corrections: { amountMinor: '100', direction: 'expense', occurredOn: '2026-01-02' } }, 'skip', false, ['CORRECTION_REQUIRED'], 'pendingInvalid'],
    ['异常完整修正', invalid(), { corrections: ALL }, 'skip', true, [], 'pendingInvalid'],
    ['状态问题不可修正', invalid([{ code: 'UNSUPPORTED_STATUS', field: 'status', cell: 'H18' }]), { corrections: ALL }, 'skip', false, ['UNCORRECTABLE_PROBLEM'], 'pendingInvalid'],
    ['公式问题不可修正', invalid([{ code: 'FORMULA_NOT_ALLOWED', cell: 'F18' }]), { corrections: ALL }, 'skip', false, ['UNCORRECTABLE_PROBLEM'], 'pendingInvalid'],
    ['无来源身份', invalid(), { sourceKey: null, corrections: ALL }, 'skip', false, ['SOURCE_ID_INVALID'], 'pendingInvalid'],
  ] as const)('%s', (_name, data, over, fallback, eligible, blockers, bucket) => {
    const review = reviewOf(state(data, over as Partial<ReviewState>));
    expect(review.defaultDecision).toBe(fallback);
    expect(review.decision).toBe(fallback);
    expect(review.eligible).toBe(eligible);
    expect(review.blockers).toEqual(blockers);
    expect(review.bucket).toBe(bucket);
  });
  it('显式决策覆盖默认值；显式跳过不再计为待处理', () => {
    expect(reviewOf(state(ready(), { decision: 'skip' }))).toMatchObject({ decision: 'skip', bucket: 'skip' });
    expect(reviewOf(state(invalid(), { decision: 'skip' }))).toMatchObject({ decision: 'skip', bucket: 'skip' });
    expect(reviewOf(state(neutral(), { decision: 'include', corrections: { direction: 'expense' } }))).toMatchObject({ bucket: 'include' });
  });
  it('生效值按修正覆盖，未修正的异常行不从原文推断', () => {
    expect(reviewOf(state(ready(), { corrections: { merchant: null, amountMinor: '5' } })).effective).toEqual({
      amountMinor: '5', direction: 'expense', occurredOn: '2026-01-02', merchant: null, note: '午餐', categoryId: null });
    expect(reviewOf(state(invalid())).effective).toEqual({ amountMinor: null, direction: null, occurredOn: null, merchant: null, note: null, categoryId: null });
    expect(reviewOf(state(neutral())).effective.direction).toBeNull();
    // Refund direction and amount are never taken from the parsed bill.
    expect(reviewOf(state(refund())).effective).toMatchObject({ direction: null, amountMinor: null, occurredOn: '2026-01-02' });
    expect(reviewOf(state(refund(), { corrections: { direction: 'expense', amountMinor: '7' } })).effective).toMatchObject({ direction: 'expense', amountMinor: '7' });
  });
});

describe('修正校验沿用 Spec 03', () => {
  it.each(['0', '0.00', '01.00', '.50', '1.', '+1.00', '1e2', ' 1.00 ', '1.000', '10000000000.00', 12.3, null])('金额 %p 拒绝', (amount) => {
    expect(() => parseCorrections({ amount })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVALID_AMOUNT' }) }));
  });
  it('金额上限与精度在边界内精确换算', () => {
    expect(parseCorrections({ amount: '9999999999.99' })).toEqual({ amountMinor: '999999999999' });
    expect(parseCorrections({ amount: '0.01' })).toEqual({ amountMinor: '1' });
    expect(parseCorrections({ amount: '12.3' })).toEqual({ amountMinor: '1230' });
  });
  it.each(['2026-02-30', '0999-12-31', '2026-1-2', '2026-01-02T00:00:00', null])('日期 %p 拒绝', (occurredOn) => {
    expect(() => parseCorrections({ occurredOn })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVALID_BUSINESS_DATE' }) }));
  });
  it.each(['INCOME', '收入', '/', null, 1])('方向 %p 拒绝', (direction) => {
    expect(() => parseCorrections({ direction })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVALID_DIRECTION' }) }));
  });
  it.each([
    [{ merchant: '商'.repeat(101) }], [{ merchant: 'a\u0007b' }], [{ merchant: 1 }], [{ note: 'n'.repeat(501) }], [{ note: 'a\0b' }],
    [{ note: '\ud800' }], [{ categoryId: 'A'.repeat(32) }], [{ categoryId: 1 }], [{ userId: 'x' }], [{}], [[]], ['x'],
  ])('文本、分类或结构 %p 拒绝', (value) => {
    expect(() => parseCorrections(value)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVALID_REQUEST' }) }));
  });
  it('商户去空白并 NFC 规范化，空字符串规范为空值', () => {
    expect(parseCorrections({ merchant: '  Café ', note: '', categoryId: null })).toEqual({ merchant: 'Café', note: null, categoryId: null });
    expect(parseCorrections({ merchant: '商'.repeat(100), note: 'n'.repeat(500) })).toBeTruthy();
    expect(parseCorrections(null)).toBeNull();
  });
  it('修正指纹与字段顺序无关，区分未提交、清空和空值', () => {
    expect(canonicalCorrections({ direction: 'income', amountMinor: '1' })).toEqual(canonicalCorrections({ amountMinor: '1', direction: 'income' }));
    expect(canonicalCorrections(undefined)).not.toEqual(canonicalCorrections(null));
    expect(canonicalCorrections({ merchant: null })).not.toEqual(canonicalCorrections({}));
  });
});

it('行视图返回规范金额和审阅信息，不暴露来源摘要', () => {
  const view = reviewView(7, state(ready(), { duplicate: 'in_file', duplicateOf: 2, duplicateOverride: true, decision: 'include',
    corrections: { amountMinor: '1230000', categoryId: 'c'.repeat(32) } }));
  expect(view.ordinal).toBe(7);
  expect(view.review).toEqual({ defaultDecision: 'skip', decision: 'include', explicit: true,
    duplicate: { reason: 'in_file', firstOrdinal: 2 }, duplicateOverride: true,
    corrections: { amount: '12300.00', categoryId: 'c'.repeat(32) },
    effective: { amount: '12300.00', direction: 'expense', occurredOn: '2026-01-02', merchant: '示例商户', note: '午餐', categoryId: 'c'.repeat(32) },
    eligible: true, blockers: [] });
  expect(JSON.stringify(view)).not.toContain(sourceKeyOf('T-1'));
});
