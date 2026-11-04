import { parseLedgerQuery, ledgerEntryId } from '../../src/ledger/query-entry.dto.js';

describe('账单筛选输入', () => {
  it('无筛选时查询全部本人账目，默认每页 20 条', () => {
    expect(parseLedgerQuery('/ledger/entries')).toEqual({ limit: 20 });
  });
  it('组合条件保留半开日期范围、方向及未分类语义', () => {
    expect(parseLedgerQuery('/ledger/entries?from=2026-12-01&to=2027-01-01&direction=expense&categoryId=uncategorized&limit=100'))
      .toEqual({ from: '2026-12-01', to: '2027-01-01', direction: 'expense', categoryId: null, limit: 100 });
    expect(parseLedgerQuery(`/ledger/entries?categoryId=${'a'.repeat(32)}`).categoryId).toBe('a'.repeat(32));
  });
  it('最高日期允许仅设置下界，不构造 10000 年', () => {
    expect(parseLedgerQuery('/ledger/entries?from=9999-12-01').from).toBe('9999-12-01');
    expect(parseLedgerQuery('/ledger/entries?from=2000-02-29').from).toBe('2000-02-29');
  });
  it.each(['from=2026-02-29', 'to=1900-02-29', 'from=0999-12-31', 'to=10000-01-01',
    'from=2026-12-31&to=2026-12-01', 'from=2026-12-01&to=2026-12-01', 'from=2026-01-01T00:00:00Z'])('非法日期或空/反向区间拒绝：%s', (query) => {
    expect(() => parseLedgerQuery(`/ledger/entries?${query}`)).toThrow(expect.objectContaining({ code: 'INVALID_BUSINESS_DATE' }));
  });
  it.each(['ownerId=victim', 'userId=victim', '__proto__=x', 'constructor=x', 'from[x]=2026-01-01',
    'from=2026-01-01&%66rom=2026-02-01', 'direction=expense&direction=income', 'limit=0', 'limit=101',
    'limit=-1', 'limit=1.5', 'limit=01', 'limit=1e2', 'limit=%2020', 'limit=', 'categoryId=null',
    'categoryId=none', 'cursor=bad', `cursor=${'x'.repeat(513)}`])('非法或歧义查询拒绝：%s', (query) => {
    expect(() => parseLedgerQuery(`/ledger/entries?${query}`)).toThrow();
  });
  it('不接受方向别名、详情筛选或非法账单标识', () => {
    expect(() => parseLedgerQuery('/ledger/entries?direction=Expense')).toThrow(expect.objectContaining({ code: 'INVALID_DIRECTION' }));
    expect(() => parseLedgerQuery('/ledger/entries/id?limit=20', true)).toThrow();
    expect(() => ledgerEntryId('../id')).toThrow();
    expect(() => ledgerEntryId('A'.repeat(32))).toThrow();
  });
});
