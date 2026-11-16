import { confirmCandidate } from '../../src/imports/import-confirm-candidate.js';
import { sourceKeyOf, type ReviewState } from '../../src/imports/import-review.js';

const row = (): ReviewState => ({
  data: { kind: 'ready', source: { sheet: '账单', row: 1 }, problems: [], sourceFields: null, sourceTime: null,
    normalized: { occurredAt: '2026-01-02T12:30:45+08:00', occurredOn: '2026-01-02', direction: 'expense', amountMinor: '1230',
      refundAmountMinor: null, transactionType: '消费', status: '成功', merchant: '商户', product: null, remark: null,
      note: null, paymentMethod: null, transactionId: 'T-1', merchantOrderId: null } },
  sourceKey: sourceKeyOf('T-1'), duplicate: null, duplicateOf: null, duplicateOverride: false, decision: 'include', corrections: null,
});

describe('确认候选行', () => {
  it('只接受明确保存的决策，跳过行不生成候选', () => {
    expect(() => confirmCandidate({ ...row(), decision: null })).toThrow('请先明确处理每一行');
    expect(confirmCandidate({ ...row(), decision: 'skip' })).toBeNull();
    expect(confirmCandidate(row())).toMatchObject({ amountMinor: 1230n, direction: 'expense', occurredOn: '2026-01-02' });
  });
  it('重复行必须明确覆盖', () => {
    expect(() => confirmCandidate({ ...row(), duplicate: 'history' })).toThrow();
    expect(confirmCandidate({ ...row(), duplicate: 'history', duplicateOverride: true })?.override).toBe(true);
  });
  it.each(['0', '-1', '1000000000000', '1.1', '01', '1e2'])('再次拒绝非法分金额 %s', (amountMinor) => {
    expect(() => confirmCandidate({ ...row(), corrections: { amountMinor } })).toThrow();
  });
  it('再次检查日期、方向和来源标识', () => {
    expect(() => confirmCandidate({ ...row(), corrections: { occurredOn: '2026-02-30' } })).toThrow();
    expect(() => confirmCandidate({ ...row(), corrections: { direction: 'other' as 'income' } })).toThrow();
    expect(() => confirmCandidate({ ...row(), sourceKey: 'bad' })).toThrow();
  });
  it('确认使用上传时的别名快照，用户修正和显式清空优先，来源身份不变', () => {
    const original = row();
    const matched = { ...original, alias: { merchant: '快照食堂', version: 1 } };
    expect(confirmCandidate(matched)).toMatchObject({ merchant: '快照食堂', sourceKey: original.sourceKey });
    expect(confirmCandidate({ ...matched, corrections: { merchant: '仅本次名称' } })?.merchant).toBe('仅本次名称');
    expect(confirmCandidate({ ...matched, corrections: { merchant: null } })?.merchant).toBeNull();
    expect(confirmCandidate(original)?.merchant).toBe('商户');
  });
  it.each(['商'.repeat(101), 'a\nb', 'a\u0000b'])('确认仍拒绝非法别名快照 %s', merchant => {
    expect(() => confirmCandidate({ ...row(), alias: { merchant, version: 1 } })).toThrow();
  });
});
