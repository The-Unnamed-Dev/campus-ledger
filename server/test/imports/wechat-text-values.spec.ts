import { readFileSync } from 'node:fs';
import { WechatBillParser } from '../../src/imports/wechat-bill-parser.js';
import { workbook, zip, escape, unzipFixture } from './xlsx-fixture.js';

type Storage = 'inline' | 'shared';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function textWorkbook(storage: Storage | 'str', content: string, ref = 'C2') {
  const parts = workbook();
  const cell = storage === 'inline' ? `<c r="${ref}" t="inlineStr"><is>${content}</is></c>`
    : storage === 'shared' ? `<c r="${ref}" t="s"><v>0</v></c>` : `<c r="${ref}" t="str"><v>${content}</v></c>`;
  parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace(new RegExp(`<c r="${ref}"[^>]*>.*?</c>`), cell));
  if (storage === 'shared') {
    parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si>${content}</si></sst>`);
    parts.set('xl/_rels/workbook.xml.rels', String(parts.get('xl/_rels/workbook.xml.rels')).replace('</Relationships>', '<Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>'));
  }
  return parts;
}

const layouts = [
  ['inline', 'plain'], ['inline', 'rich'], ['shared', 'plain'], ['shared', 'rich'],
] as const;
const content = (shape: string, text: string) => shape === 'rich' ? `<r><rPr><b/></rPr><t>${escape(text)}</t></r>` : `<t>${escape(text)}</t>`;

describe.each(layouts)('%s / %s Excel文本单次解码 (#64 / MR30)', (storage, shape) => {
  it.each([
    ['店_x005F_x0041_', '店_x0041_'],
    ['店_x005f_x000D_', '店_x000D_'],
    ['_x0041_', 'A'],
    ['_x00e9_', 'é'],
    ['_xD83D__xDE00_', '😀'],
    ['normal_under_score', 'normal_under_score'],
    ['_X0041_', '_X0041_'],
    ['_x004g_', '_x004g_'],
    ['_x41_', '_x41_'],
    ['_x005F_x005F_x0041_', '_x005FA'],
  ])('文本%s还原为%s且不递归解码', async (encoded, decoded) => {
    const result = await new WechatBillParser().parse(zip(textWorkbook(storage, content(shape, encoded))));
    expect(result.rows[0]).toMatchObject({ kind: 'ready', raw: { C: decoded }, normalized: { merchant: decoded }, problems: [] });
  });

  it.each(['000D', '000d', '0000', '0009', '000A', '007f', '0085', '009F'])('转义控制字符%s必须进入商户校验', async (hex) => {
    const result = await new WechatBillParser().parse(zip(textWorkbook(storage, content(shape, `甲_x${hex}_乙`))));
    expect(result.rows[0]).toMatchObject({ kind: 'invalid', normalized: null });
    expect(result.rows[0]!.problems).toContainEqual({ code: 'INVALID_MERCHANT', field: 'merchant', cell: 'C2' });
  });

  it.each(['_x000D_甲', '甲_x000D_', '_x000D_'])('商户边缘控制字符%s不能通过trim消失', async (encoded) => {
    const result = await new WechatBillParser().parse(zip(textWorkbook(storage, content(shape, encoded))));
    expect(result.rows[0]!.problems).toContainEqual({ code: 'INVALID_MERCHANT', field: 'merchant', cell: 'C2' });
  });

  it('XML输入分块跨越转义仍在完整t节点上解码一次', async () => {
    const value = '店_x005F_x0041_';
    const initial = textWorkbook(storage, content(shape, value));
    const path = storage === 'inline' ? 'xl/worksheets/sheet1.xml' : 'xl/sharedStrings.xml';
    const offset = String(initial.get(path)).indexOf('_x005F_');
    const padding = 8192 - offset - 3;
    expect(padding).toBeGreaterThan(0);
    const parts = textWorkbook(storage, content(shape, ' '.repeat(padding) + value));
    expect(String(parts.get(path)).indexOf('_x005F_')).toBe(8189);
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]!.normalized!.merchant).toBe('店_x0041_');
    expect(result.rows[0]!.raw['C']).toBe(' '.repeat(padding) + '店_x0041_');
  });

  it('编码后的文本预算仍然生效，不能靠解码缩短来绕过', async () => {
    const parts = textWorkbook(storage, content(shape, '_x0041_'.repeat(1171)));
    await expect(new WechatBillParser().parse(zip(parts))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });
});

describe.each<Storage>(['inline', 'shared'])('%s文本节点与字段边界 (#64 / MR30)', (storage) => {
  it('富文本节点之间不拼出新的转义序列', async () => {
    const parts = textWorkbook(storage, '<r><t>店_x00</t></r><r><t>0D_</t></r>');
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]).toMatchObject({ kind: 'ready', normalized: { merchant: '店_x000D_' }, raw: { C: '店_x000D_' } });
  });

  it('XML实体和CDATA分段属于同一个文本节点', async () => {
    const parts = textWorkbook(storage, '<t>店_x00<![CDATA[5F_]]>x00&#52;1_</t>');
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]!.normalized!.merchant).toBe('店_x0041_');
  });

  it.each(['_xD800_', '_xDC00_', '_xD83D_'])('不完整Unicode转义%s明确拒绝', async (encoded) => {
    await expect(new WechatBillParser().parse(zip(textWorkbook(storage, `<t>${encoded}</t>`))))
      .rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('UTF16代理单元不跨富文本节点拼接', async () => {
    await expect(new WechatBillParser().parse(zip(textWorkbook(storage, '<r><t>_xD83D_</t></r><r><t>_xDE00_</t></r>'))))
      .rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it.each([
    ['I2', 'transactionId', 'INVALID_TRANSACTION_ID'],
    ['J2', 'merchantOrderId', 'INVALID_MERCHANT_ORDER_ID'],
  ])('%s来源单号保留字面转义，控制字符解码后拒绝', async (ref, field, problem) => {
    const good = await new WechatBillParser().parse(zip(textWorkbook(storage, '<t>ID_x005F_x0041_</t>', ref)));
    expect(good.rows[0]!.normalized).toMatchObject({ [field!]: 'ID_x0041_' });
    for (const encoded of ['ID_x0000_', '_x000D_ID', 'ID_x007F_']) {
      const bad = await new WechatBillParser().parse(zip(textWorkbook(storage, `<t>${encoded}</t>`, ref)));
      expect(bad.rows[0]!.kind).toBe('invalid');
      expect(bad.rows[0]!.problems).toContainEqual({ code: problem, field, cell: ref });
    }
  });

  it('商品和备注按解码后的文本组合，NUL备注保留定位异常', async () => {
    const good = await new WechatBillParser().parse(zip(textWorkbook(storage, '<t>备注_x005F_x0041_</t>', 'K2')));
    expect(good.rows[0]!.normalized).toMatchObject({ remark: '备注_x0041_', note: '午餐\n备注_x0041_' });
    const bad = await new WechatBillParser().parse(zip(textWorkbook(storage, '<t>备注_x0000_</t>', 'K2')));
    expect(bad.rows[0]!.kind).toBe('invalid');
    expect(bad.rows[0]!.problems).toContainEqual({ code: 'INVALID_NOTE', field: 'remark', cell: 'K2' });
    const product = await new WechatBillParser().parse(zip(textWorkbook(storage, '<t>商品_x0000_</t>', 'D2')));
    expect(product.rows[0]!.problems).toContainEqual({ code: 'INVALID_NOTE', field: 'product', cell: 'D2' });
    expect(product.rows[0]!.problems).not.toContainEqual({ code: 'INVALID_NOTE', field: 'remark', cell: 'K2' });
  });

  it('商品与备注各自合法但合计超长时定位两列', async () => {
    const parts = textWorkbook(storage, `<t>${'商'.repeat(250)}</t>`, 'D2');
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml'))
      .replace(/<c r="K2"[^>]*>.*?<\/c>/, `<c r="K2" t="inlineStr"><is><t>${'注'.repeat(250)}</t></is></c>`));
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]!.kind).toBe('invalid');
    expect(result.rows[0]!.problems).toEqual(expect.arrayContaining([
      { code: 'INVALID_NOTE', field: 'product', cell: 'D2' }, { code: 'INVALID_NOTE', field: 'remark', cell: 'K2' },
    ]));
  });

  it('商户长度按解码后的Unicode字符校验', async () => {
    const exact = await new WechatBillParser().parse(zip(textWorkbook(storage, `<t>${'_x0041_'.repeat(100)}</t>`)));
    expect(exact.rows[0]!.normalized!.merchant).toBe('A'.repeat(100));
    const over = await new WechatBillParser().parse(zip(textWorkbook(storage, `<t>${'_x0041_'.repeat(101)}</t>`)));
    expect(over.rows[0]!.problems).toContainEqual({ code: 'INVALID_MERCHANT', field: 'merchant', cell: 'C2' });
  });

  it('引用共享字符串时不进行第二次解码', async () => {
    const parts = textWorkbook(storage, '<t>店_x005F_x0041_</t>');
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]!.raw['C']).toBe('店_x0041_');
  });
});

describe('其他Xstring存储及独立生成器夹具 (#64 / MR30)', () => {
  it('字符串v值同样解码一次，数值v不会被误解码为合法金额', async () => {
    const good = await new WechatBillParser().parse(zip(textWorkbook('str', '店_x005F_x0041_')));
    expect(good.rows[0]!.normalized!.merchant).toBe('店_x0041_');
    const parts = workbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace('<v>12.30</v>', '<v>_x0031_2.30</v>'));
    const bad = await new WechatBillParser().parse(zip(parts));
    expect(bad.rows[0]!.problems).toContainEqual({ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F2' });
  });

  it('工作表名称保留XML声明值，不套用单元格文本解码', async () => {
    const parts = workbook({ sheetName: '表_x0041_' });
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.table.sheet).toBe('表_x0041_');
    expect(result.rows[0]!.source.sheet).toBe('表_x0041_');
  });

  it('独立生成器文件还原普通业务文本，富文本按实际XML单次解码', async () => {
    const bytes = readFileSync(new URL('./fixtures/wechat-xstring-generated.xlsx', import.meta.url));
    const result = await new WechatBillParser().parse(bytes);
    expect(result.summary).toEqual({ total: 5, ready: 3, needsConfirmation: 0, invalid: 2 });
    expect(result.table.sheet).toBe('微信_x0041_');
    expect(result.rows[0]!.source.sheet).toBe('微信_x0041_');
    expect(result.rows[0]!.normalized).toMatchObject({ merchant: '店_x0041_', product: '商品_x0042_', remark: '备注_x0043_', transactionId: 'ID1_x0044_', amountMinor: '1230' });
    expect(result.rows[1]!.problems).toContainEqual({ code: 'INVALID_MERCHANT', field: 'merchant', cell: 'C3' });
    expect(result.rows[2]!.problems).toContainEqual({ code: 'INVALID_MERCHANT', field: 'merchant', cell: 'C4' });
    expect(result.rows[3]!.normalized!.merchant).toBe('店_x000D_');
    // XlsxWriter escapes the rich run twice. openpyxl removes every x005F_,
    // while a single pass (also checked with .NET XmlConvert.DecodeName)
    // decodes the actual stored run below to _x005FA. Do not infer writer intent.
    expect(unzipFixture(bytes).get('xl/sharedStrings.xml')!.toString()).toContain('<t>_x005F_x005F_x0041_</t>');
    expect(result.rows[4]!.normalized!.merchant).toBe('店_x005FA分店');
  });
});
