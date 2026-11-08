import { readFileSync } from 'node:fs';
import { parseWechatWorkbook } from '../../src/imports/wechat-parser.mjs';
import { MAX_ENTRY_AMOUNT_MINOR, parseEntryAmount } from '../../src/ledger/money.js';
import { businessDateAt } from '../../src/ledger/business-date.js';
import { HEADERS, ROW, type Cell, zip, workbook, unzipFixture } from './xlsx-fixture.js';

const parse = (bytes: Buffer) => parseWechatWorkbook(bytes, { maxAmountMinor: MAX_ENTRY_AMOUNT_MINOR.toString() });
const changed = (index: number, cell: Cell): Cell[] => ROW.map((c, i) => i === index ? cell : c);
const single = async (index: number, cell: Cell) => (await parse(zip(workbook({ rows: [changed(index, cell)] })))).rows[0]!;

describe('微信明细表解析与标准化 (#64)', () => {
  it('解析151行脱敏原格式，正常、确认和异常计数守恒，每行保留位置', async () => {
    const bytes = readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url));
    const result = await parse(bytes);
    expect(result.table).toEqual({ sheet: 'Sheet1', headerRow: 18 });
    expect(result.summary).toEqual({ total: 151, ready: 145, needsConfirmation: 6, invalid: 0 });
    expect(result.rows.map((r) => r.source.row)).toEqual(Array.from({ length: 151 }, (_, i) => i + 19));
    for (const row of result.rows) {
      expect(row.normalized!.transactionId).toMatch(/^\d{28}$/);
      expect(row.normalized!.occurredOn).toBe(businessDateAt(new Date(row.normalized!.occurredAt)));
      expect(row.normalized!.amountMinor).toMatch(/^\d+$/);
      expect(row.normalized!.remark).toBeNull();
    }
    expect(result.rows.filter((r) => r.problems.some((p) => p.code === 'REFUND_CONFIRMATION_REQUIRED'))).toHaveLength(2);
    expect(result.rows.filter((r) => r.problems.some((p) => p.code === 'NEUTRAL_CONFIRMATION_REQUIRED'))).toHaveLength(4);
  });

  it.each([1, 7, 39, 90])('表头位于第%i行，工作表名和记录数变化仍定位明细', async (headerRow) => {
    const result = await parse(zip(workbook({ headerRow, sheetName: '自定义明细表', rows: [ROW, ROW, ROW] })));
    expect(result.table).toEqual({ sheet: '自定义明细表', headerRow });
    expect(result.summary.ready).toBe(3);
    expect(result.rows[2]!.source.row).toBe(headerRow + 3);
  });

  it('列重排、额外列和表头空白/全角括号不影响字段对应', async () => {
    const order = [8, 5, 4, 0, 7, 2, 1, 10, 3, 9, 6];
    const headers = [...order.map((i) => HEADERS[i]!.replace('金额(元)', ' 金额（元）\n')), '新增说明'];
    const row = [...order.map((i) => ROW[i]!), '保留额外数据'];
    const result = await parse(zip(workbook({ headers, rows: [row] })));
    expect(result.rows[0]!.normalized).toMatchObject({ amountMinor: '1230', direction: 'expense', merchant: '示例商户', occurredOn: '2026-01-02' });
    expect(result.rows[0]!.raw['L']).toBe('保留额外数据');
  });

  it('允许缺省可选列，明确映射商品说明/收支别名', async () => {
    const order = [0, 1, 2, 4, 5, 7, 8];
    const result = await parse(zip(workbook({ headers: order.map((i) => HEADERS[i]!.replace('收/支', '收支')), rows: [order.map((i) => ROW[i]!)] })));
    expect(result.rows[0]!.kind).toBe('ready');
    expect(result.rows[0]!.normalized).toMatchObject({ product: null, remark: null, note: null, paymentMethod: null, merchantOrderId: null });
    const renamed = HEADERS.map((s) => s === '商品' ? '商品说明' : s);
    expect((await parse(zip(workbook({ headers: renamed })))).rows[0]!.normalized!.product).toBe('午餐');
  });

  it.each(['missing', 'duplicate', 'unknown'])('核心列%s时明确拒绝', async (mode) => {
    const headers = [...HEADERS];
    if (mode === 'missing') headers.splice(5, 1);
    if (mode === 'duplicate') headers.push('交易时间');
    if (mode === 'unknown') headers[5] = '金额(美元)';
    await expect(parse(zip(workbook({ headers })))).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });

  it('多个工作表中只读唯一明细表，重复明细表拒绝歧义', async () => {
    const parts = workbook();
    parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace('</sheets>', '<sheet name="说明" sheetId="2" r:id="sheet2"/></sheets>'));
    parts.set('xl/_rels/workbook.xml.rels', String(parts.get('xl/_rels/workbook.xml.rels')).replace('</Relationships>', '<Relationship Id="sheet2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'));
    parts.set('xl/worksheets/sheet2.xml', String(workbook({ headers: ['说明'], rows: [['仅供对账']] }).get('xl/worksheets/sheet1.xml')));
    expect((await parse(zip(parts))).summary.ready).toBe(1);
    parts.set('xl/worksheets/sheet2.xml', String(parts.get('xl/worksheets/sheet1.xml')));
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: 'AMBIGUOUS_TABLE' });
  });

  it.each(['0.01', '0.10', '12.30', '9999999999.99', '1.000', '1e-2', '1.23e2', '￥12.30'])('原始金额%s精确转分', async (value) => {
    const row = await single(5, { value, type: value.startsWith('￥') ? 'inlineStr' : 'n' });
    expect(row.kind).toBe('ready');
    const expected: Record<string, string> = { '0.01': '1', '0.10': '10', '12.30': '1230', '9999999999.99': '999999999999', '1.000': '100', '1e-2': '1', '1.23e2': '12300', '￥12.30': '1230' };
    expect(row.normalized!.amountMinor).toBe(expected[value]);
    if (/^\d+(?:\.\d{1,2})?$/.test(value)) expect(BigInt(row.normalized!.amountMinor)).toBe(parseEntryAmount(value));
    expect(row.raw['F']).toBe(value);
  });

  it.each(['0', '-1', '10000000000', '0.001', '12.300000000000001', 'NaN', '1,000.00', '1e99', '1e-99', '', 'USD12'])('非法或精度不可证金额%s返回定位异常', async (value) => {
    const row = await single(5, { value, type: 'n' });
    expect(row.kind).toBe('invalid');
    expect(row.normalized).toBeNull();
    expect(row.problems).toContainEqual({ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F2' });
  });

  it('异常行仍返回识别列映射与可证实时间，额外列不纳入映射', async () => {
    const headers = [...HEADERS, '无关列'];
    const row = [...changed(5, { value: '0.001', type: 'n' }), '额外私密内容'];
    const result = await parse(zip(workbook({ headers, rows: [row] })));
    expect(result.sourceColumns).toMatchObject({ time: 'A', merchant: 'C', amount: 'F' });
    expect(Object.values(result.sourceColumns)).not.toContain('L');
    expect(result.rows[0]!.sourceTime).toBe('2026-01-02T12:30:45+08:00');
    expect((await single(0, 'not-a-date')).sourceTime).toBeNull();
    expect((await single(0, { value: '2026-01-02 12:30:45', formula: '1+1' })).sourceTime).toBeNull();
  });
  it.each(['2026-02-29 12:00:00', '2026-01-01 24:00:00', '2026/01/01', '999-01-01 00:00:00', '2026-01-01T00:00:00Z', ''])('错误日期%s不自动滚入下一天', async (value) => {
    expect((await single(0, value)).problems).toContainEqual({ code: 'INVALID_DATE', field: 'time', cell: 'A2' });
  });

  it('Excel1900/1904日期、午夜和文本时间均按上海业务日期处理', async () => {
    expect((await single(0, { value: '46024.5', type: 'n', style: 1 })).normalized!.occurredAt).toBe('2026-01-02T12:00:00+08:00');
    expect((await single(0, { value: '46024', type: 'n', style: 1 })).normalized!.occurredOn).toBe('2026-01-02');
    const row = changed(0, { value: '44562.5', type: 'n', style: 1 });
    expect((await parse(zip(workbook({ date1904: true, rows: [row] })))).rows[0]!.normalized!.occurredOn).toBe('2026-01-02');
    expect((await single(0, '2026-01-01T00:00:00+08:00')).normalized!.occurredOn).toBe('2026-01-01');
  });

  it.each([{ value: '60', style: 1 }, { value: '46024', style: 0 }, { value: '46024.123456', style: 1 }, { value: '999999999', style: 1 }])('不支持的数字日期%j返回异常', async (c) => {
    expect((await single(0, { ...c, type: 'n' })).kind).toBe('invalid');
  });

  it.each(['收入', '支出'])('退款保留原金额及退款金额，%s均必须确认', async (direction) => {
    const row = changed(4, direction);
    row[7] = direction === '收入' ? '已退款¥3.25' : '已退款(¥3.25)';
    const result = (await parse(zip(workbook({ rows: [row] })))).rows[0]!;
    expect(result.kind).toBe('needs_confirmation');
    expect(result.normalized).toMatchObject({ amountMinor: '1230', refundAmountMinor: '325', direction: direction === '收入' ? 'income' : 'expense' });
    expect(result.problems).toEqual([{ code: 'REFUND_CONFIRMATION_REQUIRED' }]);
  });

  it.each(['已退款', '退款成功', '已全额退款', '已部分退款', '退款处理中'])('退款状态%s无明确金额时保持未知，由用户确认', async (status) => {
    const row = await single(7, status);
    expect(row.kind).toBe('needs_confirmation');
    expect(row.normalized!.refundAmountMinor).toBeNull();
    expect(row.normalized!.amountMinor).toBe('1230');
  });

  it.each(['已退款(¥13.00)', '已退款¥0.001', '已退款¥-1', '已退款¥乱码'])('退款金额%s异常时不产生可入账候选', async (status) => {
    expect((await single(7, status)).problems.some((p) => p.code === 'INVALID_REFUND_AMOUNT')).toBe(true);
  });

  it('中性交易保留金额且方向为空，不猜测为支出', async () => {
    const row = await single(4, '/');
    expect(row.kind).toBe('needs_confirmation');
    expect(row.normalized).toMatchObject({ direction: null, amountMinor: '1230' });
    expect(row.problems).toEqual([{ code: 'NEUTRAL_CONFIRMATION_REQUIRED' }]);
  });

  it.each(['已关闭', '等待收款', '未知状态'])('状态%s不能默认为支付成功', async (status) => {
    expect((await single(7, status)).problems.some((p) => p.code === 'UNSUPPORTED_STATUS')).toBe(true);
  });

  it('未知方向、缺少类型和不匹配的收入状态都保留为异常', async () => {
    expect((await single(4, '中性')).problems.some((p) => p.code === 'INVALID_DIRECTION')).toBe(true);
    expect((await single(1, '')).problems.some((p) => p.code === 'MISSING_TRANSACTION_TYPE')).toBe(true);
    expect((await single(4, '收入')).problems.some((p) => p.code === 'UNSUPPORTED_STATUS')).toBe(true);
    const income = changed(4, '收入'); income[7] = '已存入零钱';
    expect((await parse(zip(workbook({ rows: [income] })))).rows[0]!.kind).toBe('ready');
  });

  it('长来源单号保持原文，数字化或缺失单号列为精度异常', async () => {
    const id = '00001234567890123456789012345678901234';
    expect((await single(8, id)).normalized!.transactionId).toBe(id);
    expect((await single(8, { value: id, type: 'n' })).kind).toBe('invalid');
    expect((await single(8, '/')).kind).toBe('invalid');
    expect((await single(9, { value: '12345678901234567890', type: 'n' })).problems.some((p) => p.code === 'UNPROVEN_IDENTIFIER_PRECISION')).toBe(true);
  });

  it('商品与备注合并保留，商户和备注超长不截断', async () => {
    const r = await single(10, '不要辣');
    expect(r.normalized).toMatchObject({ product: '午餐', remark: '不要辣', note: '午餐\n不要辣' });
    expect((await single(2, '商'.repeat(101))).kind).toBe('invalid');
    expect((await single(10, '注'.repeat(501))).kind).toBe('invalid');
  });

  it('单行异常、只有额外列的非空行和空白行都不造成静默漏行', async () => {
    const sparse: Cell[] = Array<Cell>(12).fill(null); sparse[11] = '无合法字段的非空行';
    const result = await parse(zip(workbook({ rows: [ROW, changed(5, '0.001'), [], sparse, ROW] })));
    expect(result.summary).toEqual({ total: 4, ready: 2, needsConfirmation: 0, invalid: 2 });
    expect(result.rows.map((r) => r.source.row)).toEqual([2, 3, 5, 6]);
  });

  it('空明细表返回零条，空文件和损坏容器明确失败', async () => {
    expect((await parse(zip(workbook({ rows: [] })))).summary.total).toBe(0);
    await expect(parse(Buffer.alloc(0))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    await expect(parse(Buffer.from('not an excel file'))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it('公式缓存值不用于金额计算，即使值看起来合法', async () => {
    const row = await single(5, { value: '12.30', type: 'n', formula: '1+11.3' });
    expect(row.kind).toBe('invalid');
    expect(row.problems).toContainEqual({ code: 'FORMULA_NOT_ALLOWED', cell: 'F2' });
  });

  it.each(['macro', 'external', 'dtd', 'encrypted', 'duplicate-entry', 'crc'])('主动内容或损坏结构%s明确拒绝', async (mode) => {
    const parts = workbook();
    if (mode === 'macro') parts.set('xl/vbaProject.bin', 'fake macro');
    if (mode === 'external') parts.set('xl/worksheets/_rels/sheet1.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="x" TargetMode="External" Target="https://invalid.example/data"/></Relationships>');
    if (mode === 'dtd') parts.set('xl/styles.xml', '<!DOCTYPE x [<!ENTITY a "blocked">]><x/>');
    let bytes = zip(parts);
    if (mode === 'encrypted') {
      const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); bytes.writeUInt16LE(1, central + 8);
    }
    if (mode === 'duplicate-entry') {
      parts.set('xl/./styles.xml', 'same path'); bytes = zip(parts);
    }
    if (mode === 'crc') {
      const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); bytes.writeUInt32LE(0, central + 16);
    }
    await expect(parse(bytes)).rejects.toMatchObject({ code: ['macro', 'external', 'dtd'].includes(mode) ? 'UNSAFE_WORKBOOK' : mode === 'encrypted' ? 'UNSUPPORTED_FORMAT' : 'INVALID_FILE' });
  });

  it('无效XML、共享字符串引用、重复坐标及错误单元格类型被拒绝或定位', async () => {
    const parts = workbook();
    parts.set('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><not-closed>');
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    expect((await single(5, { value: '#VALUE!', type: 'e' })).problems.some((p) => p.code === 'INVALID_CELL_TYPE')).toBe(true);
    await expect(parse(zip(workbook({ rows: [changed(2, { value: '999', type: 's' })] })))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    const duplicate = workbook();
    duplicate.set('xl/worksheets/sheet1.xml', String(duplicate.get('xl/worksheets/sheet1.xml')).replace('<c r="B2"', '<c r="A2"'));
    await expect(parse(zip(duplicate))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it.each(['values', 'inline-and-value', 'nested-cell', 'root', 'content-types'])('歧义或伪造的OOXML结构%s不被拼接成正常账目', async (mode) => {
    const parts = workbook();
    let sheet = String(parts.get('xl/worksheets/sheet1.xml'));
    if (mode === 'values') sheet = sheet.replace('<v>12.30</v>', '<v>12</v><v>30</v>');
    if (mode === 'inline-and-value') sheet = sheet.replace('<v>12.30</v>', '<is><t>12</t></is><v>30</v>');
    if (mode === 'nested-cell') sheet = sheet.replace('<c r="F2"', '<extension><c r="F2"').replace('<v>12.30</v></c>', '<v>12.30</v></c></extension>');
    if (mode === 'root') sheet = sheet.replace('<worksheet ', '<unknown ').replace('</worksheet>', '</unknown>');
    if (mode === 'content-types') parts.set('[Content_Types].xml', '<unknown/>');
    parts.set('xl/worksheets/sheet1.xml', sheet);
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: ['root', 'content-types'].includes(mode) ? 'UNSUPPORTED_FORMAT' : 'INVALID_FILE' });
  });

  it('支持10000条上限，10001条、超长文本、过多ZIP条目及解压炸弹均有界拒绝', async () => {
    expect((await parse(zip(workbook({ rows: Array<Cell[]>(10000).fill(ROW) })))).summary.ready).toBe(10000);
    await expect(parse(zip(workbook({ rows: Array<Cell[]>(10001).fill(ROW) })))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await expect(parse(zip(workbook({ rows: [changed(2, '长'.repeat(8193))] })))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    const parts = workbook();
    for (let i = 0; i < 129; i++) parts.set(`extra/${i}.xml`, '');
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await expect(parse(zip(new Map([['bomb.xml', Buffer.alloc(32 * 1024 * 1024 + 1)]])))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });

  it('脱敏夹具保留数字日期、金额及文本单号的OOXML存储特征', () => {
    const parts = unzipFixture(readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url)));
    const sheet = parts.get('xl/worksheets/sheet1.xml')!.toString();
    expect(sheet.match(/<c r="A19"[^>]*>.*?<\/c>/)?.[0]).toMatch(/s="1"><v>\d+\.\d+<\/v>/);
    expect(sheet.match(/<c r="F19"[^>]*>.*?<\/c>/)?.[0]).toMatch(/s="3"><v>\d+\.\d+<\/v>/);
    expect(sheet.match(/<c r="I19"[^>]*>.*?<\/c>/)?.[0]).toMatch(/t="s"><v>\d+<\/v>/);
  });

  it('外来命名空间的同名单元格不能提前结束金额并改变金额值', async () => {
    const parts = workbook();
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml'))
      .replace('<v>12.30</v>', '<v>12</v><x:c xmlns:x="urn:foreign"/><v>30</v>'));
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: 'INVALID_FILE' });
  });

  it.each(['date-system', 'number-format', 'styles-part', 'nested-properties'])('重复或错层的日期元数据%s不能静默改变业务日期', async (mode) => {
    const parts = workbook({ rows: [changed(0, { value: '46024.5', type: 'n', style: 1 })] });
    if (mode === 'date-system') parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace('<sheets>', '<workbookPr date1904="1"/><sheets>'));
    if (mode === 'nested-properties') parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace('<workbookPr date1904="0"/>', '<ext><workbookPr date1904="1"/></ext>'));
    if (mode === 'number-format') parts.set('xl/styles.xml', String(parts.get('xl/styles.xml')).replace('</numFmts>', '<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>'));
    if (mode === 'styles-part') parts.set('xl/_rels/workbook.xml.rels', String(parts.get('xl/_rels/workbook.xml.rels')).replace('</Relationships>', '<Relationship Id="anotherStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'));
    await expect(parse(zip(parts))).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });
});
