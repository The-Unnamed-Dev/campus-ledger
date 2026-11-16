import { parseRowUpdate } from '../../src/imports/import-preview.controller.js';
import { aliasKeyOf, effectiveValues, normalizeAliasText, reviewOf, stagedAliasKey, type ReviewState, type StagedPreview } from '../../src/imports/import-review.js';

const data: StagedPreview = { kind: 'invalid', source: { sheet: '账单', row: 2 }, normalized: null, sourceTime: null,
  sourceFields: { merchant: ' 商户 ' }, problems: [{ code: 'INVALID_AMOUNT', field: 'amount' }] };
const body = { version: 1, source: data.source, corrections: { merchant: '学校食堂' }, saveMerchantAlias: true };

describe('个人商户别名输入与匹配', () => {
  it('NFKC、首尾与连续空白规范化，不折叠大小写，摘要版本独立于来源交易身份', () => {
    expect(normalizeAliasText('  ＡＢＣ　商户  门店  ')).toBe('ABC 商户 门店');
    expect(aliasKeyOf(normalizeAliasText('ＡＢＣ　商户')!)).toBe(aliasKeyOf('ABC 商户'));
    expect(aliasKeyOf('ABC 商户')).not.toBe(aliasKeyOf('abc 商户'));
    expect(aliasKeyOf('é')).toBe(aliasKeyOf(normalizeAliasText('e\u0301')!));
    expect(aliasKeyOf('商户')).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([null, undefined, 123, '', '   ', '/', ' ／ ', 'a\u0000b', 'a\tb', 'a\nb', 'a\u007fb', 'a\u0085b', '\ud800', '字'.repeat(101)])(
    '不可用原文被拒绝 %#', (value) => expect(normalizeAliasText(value)).toBeNull());
  it('按字符数校验商户，NFKC 展开后超长仍拒绝', () => {
    expect(normalizeAliasText('😀'.repeat(100))).toBe('😀'.repeat(100));
    expect(normalizeAliasText('😀'.repeat(101))).toBeNull();
    expect(normalizeAliasText('㍿'.repeat(30))).toBeNull();
  });
  it('其他字段非法的行仍可提取可用商户，商户自身问题或公式单元格不可提取', () => {
    expect(stagedAliasKey(data, 'C')).toBe(aliasKeyOf('商户'));
    expect(stagedAliasKey({ ...data, problems: [{ code: 'INVALID_MERCHANT', field: 'merchant' }] }, 'C')).toBeNull();
    expect(stagedAliasKey({ ...data, problems: [{ code: 'FORMULA', cell: 'C2' }] }, 'C')).toBeNull();
    expect(stagedAliasKey(data, undefined)).toBeNull();
    expect(stagedAliasKey({ ...data, sourceFields: null }, 'C')).toBeNull();
  });
  it('保存必须显式选择并在同一请求携带合法修正商户，普通修正不隐含保存', () => {
    expect(parseRowUpdate(body)).toMatchObject({ saveMerchantAlias: true, corrections: { merchant: '学校食堂' } });
    expect(parseRowUpdate({ ...body, saveMerchantAlias: false })).toMatchObject({ saveMerchantAlias: false });
    const once = { version: body.version, source: body.source, corrections: body.corrections };
    expect(parseRowUpdate(once)).not.toHaveProperty('saveMerchantAlias');
  });
  it.each([
    { ...body, saveMerchantAlias: 'true' }, { ...body, saveMerchantAlias: null },
    { ...body, corrections: null }, { ...body, corrections: { note: '备注' } },
    { ...body, corrections: { merchant: null } }, { ...body, corrections: { merchant: '  ' } },
    { ...body, corrections: { merchant: 'a\nb' } }, { ...body, corrections: { merchant: '字'.repeat(101) } },
    { version: 1, source: data.source, saveMerchantAlias: true },
  ])('拒绝不完整或非法保存请求 %#', (value) => expect(() => parseRowUpdate(value)).toThrow());
  it('用户修正（含显式清空）优先于快照，快照不充当异常行的显式修正', () => {
    const state: ReviewState = { data, sourceKey: 'a'.repeat(64), duplicate: null, duplicateOf: null, duplicateOverride: false,
      decision: null, corrections: null, alias: { merchant: '学校食堂', version: 2 } };
    expect(effectiveValues(state).merchant).toBe('学校食堂');
    expect(effectiveValues({ ...state, corrections: { merchant: '另一个名称' } }).merchant).toBe('另一个名称');
    expect(effectiveValues({ ...state, corrections: { merchant: null } }).merchant).toBeNull();
    expect(reviewOf(state).blockers).toContain('CORRECTION_REQUIRED');
    expect(reviewOf(state).defaultDecision).toBe('skip');
  });
});
