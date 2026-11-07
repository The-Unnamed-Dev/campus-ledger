import { WechatBillParser } from '../../src/imports/wechat-bill-parser.js';
import { parseWechatWorkbook } from '../../src/imports/wechat-parser.mjs';
import { ROW, workbook, zip } from './xlsx-fixture.js';

type Storage = 'inline' | 'shared';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function stringWorkbook(storage: Storage, content: string): Map<string, Buffer | string> {
  const parts = workbook();
  const cell = storage === 'inline' ? `<c r="F2" t="inlineStr"><is>${content}</is></c>` : '<c r="F2" t="s"><v>0</v></c>';
  parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml'))
    .replace(/<c r="F2"[^>]*>.*?<\/c>/, cell));
  if (storage === 'shared') {
    parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si>${content}</si></sst>`);
    parts.set('xl/_rels/workbook.xml.rels', String(parts.get('xl/_rels/workbook.xml.rels'))
      .replace('</Relationships>', '<Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>'));
  }
  return parts;
}

const ambiguous: [label: string, content: string][] = [
  ['嵌套文本', '<t>12<t>3</t>45</t>'],
  ['重复普通文本', '<t>12</t><t>30</t>'],
  ['普通文本后混入富文本', '<t>12.</t><r><t>30</t></r>'],
  ['富文本后混入普通文本', '<r><t>12.</t></r><t>30</t>'],
  ['错层文本', '<extension><t>12.30</t></extension>'],
  ['文本内嵌元素', '<t>12<r/>.30</t>'],
  ['富文本内重复文本', '<r><t>12.</t><t>30</t></r>'],
  ['嵌套富文本', '<r><r><t>12.30</t></r></r>'],
  ['缺少文本的富文本', '<r><t>12.30</t></r><r><rPr><b/></rPr></r>'],
  ['文本后追加格式', '<r><t>12.30</t><rPr><b/></rPr></r>'],
  ['重复格式节点', '<r><rPr/><rPr/><t>12.30</t></r>'],
  ['格式内隐藏文本', '<r><rPr><t>12</t></rPr><t>.30</t></r>'],
  ['属性节点内嵌文本', '<r><rPr><b><t>12</t></b></rPr><t>.30</t></r>'],
  ['容器裸文本', '12<t>.30</t>'],
  ['文本尾部裸文本', '<t>12</t>.30'],
  ['富文本裸文本', '<r>12<t>.30</t></r>'],
  ['注音后追加正文', '<t>12</t><rPh sb="0" eb="2"><t>ignored</t></rPh><r><t>.30</t></r>'],
  ['注音内嵌套文本', '<t>12.30</t><rPh sb="0" eb="1"><t>a<t>b</t>c</t></rPh>'],
  ['注音内重复文本', '<t>12.30</t><rPh sb="0" eb="1"><t>a</t><t>b</t></rPh>'],
  ['注音缺少文本', '<t>12.30</t><rPh sb="0" eb="1"/>'],
  ['注音属性后追加正文', '<phoneticPr fontId="0"/><t>12.30</t>'],
  ['重复注音属性', '<t>12.30</t><phoneticPr fontId="0"/><phoneticPr fontId="0"/>'],
  ['注音属性内文本', '<t>12</t><phoneticPr fontId="0"><t>.30</t></phoneticPr>'],
  ['外来命名空间文本', '<t>12<x:t xmlns:x="urn:foreign">3</x:t>45</t>'],
];

const valid: [label: string, content: string, raw: string][] = [
  ['普通文本', '<t>12.30</t>', '12.30'],
  ['CDATA与实体', '<t>1<![CDATA[2.]]>&#51;0</t>', '12.30'],
  ['多个富文本run', '<r><t>12.</t></r><r><t>30</t></r>', '12.30'],
  ['有字体格式的富文本', '<r><rPr><rFont val="Calibri"/><sz val="11"/><b/><color rgb="FF000000"/></rPr><t>12.</t></r><r><rPr><i/><u val="single"/></rPr><t>30</t></r>', '12.30'],
  ['普通文本带注音', '<t>12.30</t><rPh sb="0" eb="2"><t>ignored</t></rPh><phoneticPr fontId="0"/>', '12.30'],
  ['富文本带多个注音', '<r><t>12.</t></r><r><t>30</t></r><rPh sb="0" eb="1"><t>one</t></rPh><rPh sb="1" eb="2"><t>two</t></rPh>', '12.30'],
  ['保留首尾空格', '<t xml:space="preserve"> 12.30 </t>', ' 12.30 '],
  ['XML格式空白', '\n<r>\n<rPr>\n<b/>\n</rPr>\n<t>12.</t>\n</r>\n<r><t>30</t></r>\n', '12.30'],
];

describe.each<Storage>(['inline', 'shared'])('%s 字符串结构及原文完整性 (#64 / MR30)', (storage) => {
  it.each(ambiguous)('%s明确拒绝，不产生金额候选', async (_label, content) => {
    await expect(parseWechatWorkbook(zip(stringWorkbook(storage, content)), { maxAmountMinor: '999999999999' }))
      .rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it.each(valid)('%s保留全部正文、精确金额及位置', async (_label, content, raw) => {
    const result = await parseWechatWorkbook(zip(stringWorkbook(storage, content)), { maxAmountMinor: '999999999999' });
    expect(result.rows[0]).toMatchObject({ kind: 'ready', raw: { F: raw },
      normalized: { amountMinor: '1230' }, source: { sheet: '微信明细', row: 2 }, problems: [] });
  });

  it('跨XML分块的8192字符完整保留，8193字符明确超限', async () => {
    const raw = `${' '.repeat(8187)}12.30`;
    const result = await parseWechatWorkbook(zip(stringWorkbook(storage, `<t xml:space="preserve">${raw}</t>`)), { maxAmountMinor: '999999999999' });
    expect(result.rows[0]!.raw['F']).toBe(raw);
    expect(result.rows[0]!.normalized!.amountMinor).toBe('1230');
    await expect(parseWechatWorkbook(zip(stringWorkbook(storage, `<t>${raw} </t>`)), { maxAmountMinor: '999999999999' }))
      .rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });

  it.each([
    '<r><t>12.30</t></r><r><t>' + ' '.repeat(8188) + '</t></r>',
    '<t>12.30</t><rPh sb="0" eb="1"><t>' + 'x'.repeat(8188) + '</t></rPh>',
  ])('富文本与注音同样累计计入字符串预算 %#', async (content) => {
    await expect(parseWechatWorkbook(zip(stringWorkbook(storage, content)), { maxAmountMinor: '999999999999' }))
      .rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });

  it('空字符串返回行级金额异常，不影响后续单元格', async () => {
    const result = await parseWechatWorkbook(zip(stringWorkbook(storage, '')), { maxAmountMinor: '999999999999' });
    expect(result.rows[0]).toMatchObject({ kind: 'invalid', raw: { F: '', I: ROW[8] }, normalized: null });
    expect(result.rows[0]!.problems).toContainEqual({ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F2' });
  });

  it.each(ambiguous.slice(0, 4))('生产worker拒绝%s，退出后可继续正常解析', async (_label, content) => {
    const parser = new WechatBillParser();
    await expect(parser.parse(zip(stringWorkbook(storage, content)))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    expect((await parser.parse(zip(workbook()))).summary).toEqual({ total: 1, ready: 1, needsConfirmation: 0, invalid: 0 });
  });

  it.each(valid.slice(0, 6))('生产worker正确处理%s', async (_label, content, raw) => {
    const result = await new WechatBillParser().parse(zip(stringWorkbook(storage, content)));
    expect(result.rows[0]).toMatchObject({ kind: 'ready', raw: { F: raw }, normalized: { amountMinor: '1230' }, problems: [] });
  });
});

describe('相邻OOXML层级与状态边界 (#64 / MR30)', () => {
  it.each(['xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml',
    'xl/_rels/workbook.xml.rels', '[Content_Types].xml', 'xl/workbook.xml'])('部件%s不能包含第二个根节点', async (path) => {
    const parts = stringWorkbook('shared', '<t>12.30</t>');
    const source = String(parts.get(path));
    const root = source.match(/<(sst|worksheet|styleSheet|Relationships|Types|workbook)\b[^>]*>/)![0];
    parts.set(path, source + root.replace(/>$/, '/>'));
    await expect(new WechatBillParser().parse(zip(parts))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('共享字符串总字符预算4MiB边界通过，多一字符明确超限', async () => {
    const parts = stringWorkbook('shared', '<t>12.30</t>');
    const filler = `<si><t>${'x'.repeat(8192)}</t></si>`.repeat(511) + `<si><t>${'x'.repeat(8187)}</t></si>`;
    parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si><t>12.30</t></si>${filler}</sst>`);
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]!.normalized!.amountMinor).toBe('1230');
    parts.set('xl/sharedStrings.xml', String(parts.get('xl/sharedStrings.xml')).replace('</sst>', '<si><t>x</t></si></sst>'));
    await expect(new WechatBillParser().parse(zip(parts))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });

  it.each(['<v>12<t>3</t>45</v>', '<v>12<extension/>.30</v>', '<v>12</v>.30', '<t>12.30</t>'])('数值单元格不捕获内嵌或错层文本 %#', async (content) => {
    const parts = workbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace('<v>12.30</v>', content));
    await expect(new WechatBillParser().parse(zip(parts))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it.each(['<extension><si><t>12.30</t></si></extension>', '<t>12.30</t>', '<si><t>12.30</t></si>ignored'])('共享字符串容器拒绝错层或裸文本 %#', async (content) => {
    const parts = stringWorkbook('shared', '<t>12.30</t>');
    parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}">${content}</sst>`);
    await expect(new WechatBillParser().parse(zip(parts))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('共享字符串各项重置模式，重复引用不混入其他项或注音', async () => {
    const parts = stringWorkbook('shared', '<t>12.30</t>');
    parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si/><si><r><t>12.</t></r><r><t>30</t></r><rPh sb="0" eb="2"><t>ignored</t></rPh></si><si><t>ordinary</t></si></sst>`);
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml'))
      .replace('<c r="F2" t="s"><v>0</v></c>', '<c r="F2" t="s"><v>1</v></c>')
      .replace(/<c r="D2"[^>]*>.*?<\/c>/, '<c r="D2" t="s"><v>1</v></c>')
      .replace(/<c r="K2"[^>]*>.*?<\/c>/, '<c r="K2" t="s"><v>2</v></c>'));
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]).toMatchObject({ kind: 'ready', raw: { D: '12.30', F: '12.30', K: 'ordinary' },
      normalized: { amountMinor: '1230', product: '12.30', remark: 'ordinary' }, problems: [] });
  });
});
