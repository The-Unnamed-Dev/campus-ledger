import { readFileSync } from 'node:fs';
import { WechatBillParser } from '../../src/imports/wechat-bill-parser.js';
import { ROW, workbook, zip, unzipFixture } from './xlsx-fixture.js';

function numericWorkbook() {
  const row = [...ROW]; row[0] = { value: '46024.5', type: 'n', style: 1 };
  return workbook({ rows: [row] });
}

function styles(parts: Map<string, Buffer | string>, edit: (xml: string) => string): void {
  parts.set('xl/styles.xml', edit(String(parts.get('xl/styles.xml'))));
}

const failure = (parts: Map<string, Buffer | string>) => new WechatBillParser().parse(zip(parts))
  .then(() => 'SUCCESS', (error: { code?: string }) => error.code);

describe('微信日期样式数值与引用边界 (#64 / MR30)', () => {
  it('numFmt与xf都缺少ID不能通过undefined映射创造日期', async () => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('numFmtId="164" formatCode', 'formatCode').replace('<xf numFmtId="164"/>', '<xf/>'));
    expect(await failure(parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['', '14.5', '1.4e1', '0xE', '-1', '+14', 'NaN', 'Infinity', '4294967296', '1 4', '１４'])('xf格式ID %s 先校验词法与UInt32范围', async (id) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('<xf numFmtId="164"/>', `<xf numFmtId="${id}"/>`));
    expect(await failure(parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['', '164.5', '1.64e2', '0xA4', '-1', '4294967296'])('自定义格式ID %s 不得进入映射表', async (id) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('numFmtId="164" formatCode', `numFmtId="${id}" formatCode`));
    expect(await failure(parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['0164', '000000164', ' 0164 '])('合法定义ID %s 和引用164关联到相同格式', async (id) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('numFmtId="164" formatCode', `numFmtId="${id}" formatCode`));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]).toMatchObject({ kind: 'ready', normalized: { occurredAt: '2026-01-02T12:00:00+08:00' } });
  });

  it('原格式151条的前导零格式ID保持全部日期和结果', async () => {
    const parts = unzipFixture(readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url)));
    const control = await new WechatBillParser().parse(zip(parts));
    styles(parts, (xml) => xml.replace('numFmtId="164" formatCode', 'numFmtId="0164" formatCode'));
    expect(await new WechatBillParser().parse(zip(parts))).toEqual(control);
  });

  it.each(['164', '0164', '000164'])('归一化后重复的格式定义 %s 明确拒绝', async (id) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('</numFmts>', `<numFmt numFmtId="${id}" formatCode="yyyy/mm/dd"/></numFmts>`));
    expect(await failure(parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it('UInt32最大格式ID在定义和引用均合法时精确匹配', async () => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replaceAll('numFmtId="164"', 'numFmtId="4294967295"'));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]!.normalized!.occurredOn).toBe('2026-01-02');
  });

  it.each(['', '1.0', '1e0', '0x1', '-1', '4294967296', '4294967295', '2'])('单元格样式下标 %s 必须合法且实际存在', async (id) => {
    const parts = numericWorkbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace('<c r="A2" t="n" s="1">', `<c r="A2" t="n" s="${id}">`));
    expect(await failure(parts)).toBe('INVALID_FILE');
  });

  it('样式下标001与格式引用0164均按数字关联', async () => {
    const parts = numericWorkbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace('<c r="A2" t="n" s="1">', '<c r="A2" t="n" s="001">'));
    styles(parts, (xml) => xml.replace('<xf numFmtId="164"/>', '<xf numFmtId="0164"/>'));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]!.normalized!.occurredOn).toBe('2026-01-02');
  });

  it('缺省numFmtId是General，数字日期必须有实际日期格式', async () => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('<xf numFmtId="164"/>', '<xf/>'));
    const row = (await new WechatBillParser().parse(zip(parts))).rows[0]!;
    expect(row.kind).toBe('invalid');
    expect(row.problems).toContainEqual({ code: 'INVALID_DATE', field: 'time', cell: 'A2' });
  });

  it('缺省样式与General不影响明确的文本日期和金额', async () => {
    const parts = workbook();
    styles(parts, (xml) => xml.replace('<xf numFmtId="0"/>', '<xf/>'));
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replaceAll(' s="0"', ''));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]).toMatchObject({ kind: 'ready', normalized: { amountMinor: '1230' } });
  });

  it('没有样式部件时默认General仍可读取文本日期', async () => {
    const parts = workbook();
    parts.delete('xl/styles.xml');
    parts.set('xl/_rels/workbook.xml.rels', String(parts.get('xl/_rels/workbook.xml.rels')).replace(/<Relationship Id="styles"[^>]*\/>/, ''));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]!.kind).toBe('ready');
  });

  it.each(['14', '014', '22'])('内置日期格式%s仍然正确读取', async (id) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('<xf numFmtId="164"/>', `<xf numFmtId="${id}"/>`));
    expect((await new WechatBillParser().parse(zip(parts))).rows[0]!.normalized!.occurredOn).toBe('2026-01-02');
  });

  it.each(['numFmtId="165"', 'numFmtId="14" xfId="0x0"', 'numFmtId="14" xfId="1"', 'numFmtId="14" applyNumberFormat="2"'])('悬空或非法格式属性%s明确拒绝', async (attributes) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('<xf numFmtId="164"/>', `<xf ${attributes}/>`));
    expect(await failure(parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it('父样式不为缺少numFmtId的cellXf凭空提供日期', async () => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('<cellXfs', '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs')
      .replace('<xf numFmtId="164"/>', '<xf xfId="0"/>'));
    const row = (await new WechatBillParser().parse(zip(parts))).rows[0]!;
    expect(row.problems).toContainEqual({ code: 'INVALID_DATE', field: 'time', cell: 'A2' });
  });

  it.each(['money', 'day month', '0yyyy-mm-dd', '[broken]yyyy-mm-dd', '"literal yyyy-mm-dd"'])('非受支持的日历格式%s不猜测成日期', async (format) => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('formatCode="yyyy-mm-dd hh:mm:ss"', `formatCode="${format.replaceAll('"', '&quot;')}"`));
    const row = (await new WechatBillParser().parse(zip(parts))).rows[0]!;
    expect(row.kind).toBe('invalid');
    expect(row.problems).toContainEqual({ code: 'INVALID_DATE', field: 'time', cell: 'A2' });
  });

  it.each(['0x2', '2e0', '2.0', '4294967296'])('相邻行号属性%s也不接受Number隐式转换', async (id) => {
    const parts = numericWorkbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace('<row r="2">', `<row r="${id}">`));
    expect(await failure(parts)).toBe('INVALID_FILE');
  });

  it('超长非日历格式直接报告日期异常，不触发回溯直到worker超时', async () => {
    const parts = numericWorkbook();
    styles(parts, (xml) => xml.replace('formatCode="yyyy-mm-dd hh:mm:ss"', `formatCode="${'y'.repeat(6000)}mZ"`));
    const row = (await new WechatBillParser().parse(zip(parts))).rows[0]!;
    expect(row.kind).toBe('invalid');
    expect(row.problems).toContainEqual({ code: 'INVALID_DATE', field: 'time', cell: 'A2' });
  });
});
