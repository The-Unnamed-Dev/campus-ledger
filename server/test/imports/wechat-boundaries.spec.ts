import { readFileSync } from 'node:fs';
import { serialize } from 'node:v8';
import type { Worker } from 'node:worker_threads';
import { WechatBillParser } from '../../src/imports/wechat-bill-parser.js';
import { WECHAT_RESULT_LIMITS } from '../../src/imports/wechat-parser.mjs';
import { HEADERS, ROW, type Cell, escape, workbook, zip, unzipFixture } from './xlsx-fixture.js';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function numericDateWorkbook(): Map<string, Buffer | string> {
  const row = [...ROW]; row[0] = { value: '46024.5', type: 'n', style: 1 };
  const parts = workbook({ rows: [row] });
  parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace(/<workbookPr\b[^>]*\/>/, ''));
  return parts;
}

function insert(parts: Map<string, Buffer | string>, path: string, tag: string, content: string): void {
  parts.set(path, String(parts.get(path)).replace(`</${tag}>`, `${content}</${tag}>`));
}

function repeatedTextWorkbook({ rowCount = 400, copies = 20, text = 'x'.repeat(8192), product = false, padding }:
  { rowCount?: number; copies?: number; text?: string; product?: boolean; padding?: string } = {}) {
  const headers = [...HEADERS, ...Array.from({ length: copies }, (_, i) => `额外${i}`)];
  const row: Cell[] = [...ROW, ...Array.from({ length: copies }, () => ({ value: '0', type: 's' }))];
  if (product) row[3] = { value: '0', type: 's' };
  if (padding !== undefined) { headers.push('补齐'); row.push(padding); }
  const parts = workbook({ headers, rows: Array<Cell[]>(rowCount).fill(row) });
  parts.set('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si><t>${escape(text)}</t></si></sst>`);
  insert(parts, 'xl/_rels/workbook.xml.rels', 'Relationships', '<Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>');
  const rowCharacters = row.reduce<number>((sum, cell) => sum + (cell === null ? 0 : typeof cell === 'string'
    ? cell.length : cell.type === 's' ? text.length : cell.value.length), 0);
  return { parts, resolvedCharacters: headers.join('').length + rowCharacters * rowCount };
}

class ObservedParser extends WechatBillParser {
  readonly workers: Worker[] = [];
  readonly messageKinds: string[] = [];
  protected override startWorker(bytes: Uint8Array): Worker {
    const worker = super.startWorker(bytes);
    worker.on('message', (message: { result?: unknown; failure?: string }) => {
      this.messageKinds.push(message.failure ?? (message.result ? 'result' : 'unknown'));
    });
    this.workers.push(worker);
    return worker;
  }
}

// Report compact outcomes on failure; never dump a potentially amplified result.
const code = (parser: WechatBillParser, parts: Map<string, Buffer | string>) => parser.parse(zip(parts))
  .then(() => 'SUCCESS', (error: { code?: string }) => error.code);

describe('微信元数据实际根与容器身份 (#64 / MR30)', () => {
  it.each([
    [undefined, '2026-01-02'], ['0', '2026-01-02'], ['false', '2026-01-02'],
    ['1', '2030-01-03'], ['true', '2030-01-03'],
  ])('真实根日期属性 %s 正确解释，缺省采用1900', async (date1904, day) => {
    const parts = numericDateWorkbook();
    if (date1904 !== undefined) parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml'))
      .replace('<sheets>', `<workbookPr date1904="${date1904}"/><sheets>`));
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]).toMatchObject({ kind: 'ready', normalized: { occurredAt: `${day}T12:00:00+08:00`, occurredOn: day }, problems: [] });
  });

  it.each(['', '2', 'TRUE', '-1'])('非法日期系统属性 %s 不能静默退回默认值', async (value) => {
    const parts = numericDateWorkbook();
    parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace('<sheets>', `<workbookPr date1904="${value}"/><sheets>`));
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['foreign', 'main'])('脱敏原格式中的%s同名父节点不能改变整表日期', async (namespace) => {
    const parts: Map<string, Buffer | string> = unzipFixture(readFileSync(new URL('./fixtures/wechat-sanitized.xlsx', import.meta.url)));
    parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml')).replace(/<workbookPr\b[^>]*(?:\/>|>.*?<\/workbookPr>)/, ''));
    parts.set('xl/worksheets/sheet1.xml', String(parts.get('xl/worksheets/sheet1.xml')).replace(/(<c r="A19"[^>]*><v>).*?(<\/v>)/, '$146024.5$2'));
    const control = await new WechatBillParser().parse(zip(parts));
    expect(control.rows[0]!.normalized!.occurredAt).toBe('2026-01-02T12:00:00+08:00');
    const parent = namespace === 'foreign' ? 'x:workbook' : 'workbook';
    insert(parts, 'xl/workbook.xml', 'workbook', `<extLst><ext uri="urn:review"><${parent} xmlns:x="urn:foreign"><workbookPr date1904="1"/></${parent}></ext></extLst>`);
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it('合法命名空间前缀与无关扩展不改变根日期属性', async () => {
    const parts = numericDateWorkbook();
    parts.set('xl/workbook.xml', String(parts.get('xl/workbook.xml'))
      .replace('<workbook ', `<s:workbook xmlns:s="${MAIN}" `).replace('<sheets>', '<s:workbookPr date1904="1"/><sheets>')
      .replace('</workbook>', '<extLst><ext uri="urn:example"><x:workbookPr xmlns:x="urn:foreign" date1904="0"/></ext></extLst></s:workbook>'));
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.rows[0]!.normalized!.occurredAt).toBe('2030-01-03T12:00:00+08:00');
  });

  it.each(['foreign', 'main'])('同名%s sheets容器不能声明工作表', async (namespace) => {
    const parts = numericDateWorkbook();
    const source = String(parts.get('xl/workbook.xml')), sheets = source.match(/<sheets>.*?<\/sheets>/)![0];
    const payload = namespace === 'main' ? sheets : sheets.replace('<sheets>', '<x:sheets xmlns:x="urn:foreign">').replace('</sheets>', '</x:sheets>');
    parts.set('xl/workbook.xml', source.replace(sheets, `<extLst><ext uri="urn:review">${payload}</ext></extLst>`));
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['foreign', 'main'])('同名%s styleSheet容器不能提供日期样式', async (namespace) => {
    const parts = numericDateWorkbook();
    const source = String(parts.get('xl/styles.xml')), xfs = source.match(/<cellXfs\b[^>]*>.*?<\/cellXfs>/)![0];
    const parent = namespace === 'foreign' ? 'x:styleSheet' : 'styleSheet';
    parts.set('xl/styles.xml', source.replace(xfs, `<extLst><ext uri="urn:review"><${parent} xmlns:x="urn:foreign">${xfs}</${parent}></ext></extLst>`));
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['foreign', 'main'])('同名%s numFmts容器不能提供自定义日期格式', async (namespace) => {
    const parts = numericDateWorkbook();
    const source = String(parts.get('xl/styles.xml')), formats = source.match(/<numFmts\b[^>]*>.*?<\/numFmts>/)![0];
    const payload = namespace === 'main' ? formats : formats.replace('<numFmts count="1">', '<x:numFmts xmlns:x="urn:foreign">').replace('</numFmts>', '</x:numFmts>');
    parts.set('xl/styles.xml', source.replace(formats, `<extLst><ext uri="urn:review">${payload}</ext></extLst>`));
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['foreign', 'main'])('同名%s cellXfs容器中的xf不能改变样式下标', async (namespace) => {
    const parts = numericDateWorkbook();
    const parent = namespace === 'foreign' ? 'x:cellXfs' : 'cellXfs';
    insert(parts, 'xl/styles.xml', 'styleSheet', `<extLst><ext uri="urn:review"><${parent} xmlns:x="urn:foreign"><xf numFmtId="14"/></${parent}></ext></extLst>`);
    expect(await code(new WechatBillParser(), parts)).toBe('UNSUPPORTED_FORMAT');
  });

  it.each(['foreign', 'main'])('同名%s Relationships容器不能增加关系', async (namespace) => {
    const parts = numericDateWorkbook();
    const parent = namespace === 'foreign' ? 'x:Relationships' : 'Relationships';
    insert(parts, 'xl/_rels/workbook.xml.rels', 'Relationships', `<ext><${parent} xmlns:x="urn:foreign"><Relationship Id="fake" Type="urn:unused" Target="fake.xml"/></${parent}></ext>`);
    expect(await code(new WechatBillParser(), parts)).toBe('INVALID_FILE');
  });

  it.each(['foreign', 'main'])('同名%s Types容器不能提供内容类型', async (namespace) => {
    const parts = numericDateWorkbook();
    const source = String(parts.get('[Content_Types].xml')), override = source.match(/<Override\b[^>]*\/>/)![0];
    const parent = namespace === 'foreign' ? 'x:Types' : 'Types';
    parts.set('[Content_Types].xml', source.replace(override, `<ext><${parent} xmlns:x="urn:foreign">${override}</${parent}></ext>`));
    expect(await code(new WechatBillParser(), parts)).toBe('INVALID_FILE');
  });

  it.each(['foreign', 'main'])('同名%s worksheet容器不能提供明细数据', async (namespace) => {
    const parts = numericDateWorkbook();
    const source = String(parts.get('xl/worksheets/sheet1.xml')), data = source.match(/<sheetData>.*?<\/sheetData>/)![0];
    const parent = namespace === 'foreign' ? 'x:worksheet' : 'worksheet';
    parts.set('xl/worksheets/sheet1.xml', source.replace(data, `<extLst><ext uri="urn:review"><${parent} xmlns:x="urn:foreign">${data}</${parent}></ext></extLst>`));
    expect(await code(new WechatBillParser(), parts)).toBe('INVALID_FILE');
  });
});

describe('微信解析结果预算与主线程边界 (#64 / MR30)', () => {
  it.each([400, 1000])('%i行高复用共享字符串只回传RESOURCE_LIMIT，退出后可继续解析', async (rowCount) => {
    const { parts } = repeatedTextWorkbook({ rowCount });
    const parser = new ObservedParser();
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await code(parser, parts)).toBe('RESOURCE_LIMIT');
      expect(parser.workers.at(-1)!.threadId).toBe(-1);
    }
    expect(parser.messageKinds).toEqual(['RESOURCE_LIMIT', 'RESOURCE_LIMIT', 'RESOURCE_LIMIT']);
    expect((await parser.parse(zip(workbook()))).summary.ready).toBe(1);
    expect(parser.workers.at(-1)!.threadId).toBe(-1);
  });

  it('按实际引用累计4Mi字符边界允许，增加一个字符即在worker中拒绝', async () => {
    const base = repeatedTextWorkbook({ rowCount: 1, copies: 511, padding: '' });
    const remaining = WECHAT_RESULT_LIMITS.resolvedCharacters - base.resolvedCharacters;
    expect(remaining).toBeGreaterThan(0); expect(remaining).toBeLessThan(8192);
    const exact = repeatedTextWorkbook({ rowCount: 1, copies: 511, padding: 'p'.repeat(remaining) });
    expect(exact.resolvedCharacters).toBe(WECHAT_RESULT_LIMITS.resolvedCharacters);
    const parser = new ObservedParser();
    const result = await parser.parse(zip(exact.parts));
    expect(result.rows[0]!.kind).toBe('ready');
    expect(Object.values(result.rows[0]!.raw).reduce((n, text) => n + text.length, 0)).toBeGreaterThan(4_000_000);
    const over = repeatedTextWorkbook({ rowCount: 1, copies: 511, padding: 'p'.repeat(remaining + 1) });
    expect(await code(parser, over.parts)).toBe('RESOURCE_LIMIT');
    expect(parser.messageKinds).toEqual(['result', 'RESOURCE_LIMIT']);
    expect((await parser.parse(zip(workbook()))).summary.ready).toBe(1);
  });

  it('引用预算覆盖非明细工作表，不能通过拆表绕过', async () => {
    const { parts } = repeatedTextWorkbook({ rowCount: 1, copies: 256 });
    const source = String(parts.get('xl/worksheets/sheet1.xml')).replace('<t>交易时间</t>', '<t>说明</t>');
    parts.set('xl/worksheets/sheet2.xml', source);
    insert(parts, 'xl/workbook.xml', 'sheets', '<sheet name="说明" sheetId="2" r:id="sheet2"/>');
    insert(parts, 'xl/_rels/workbook.xml.rels', 'Relationships', '<Relationship Id="sheet2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>');
    expect(await code(new WechatBillParser(), parts)).toBe('RESOURCE_LIMIT');
  });

  it('按序列化字节限制复制后的正文、标准化字段和键名，未超引用预算也会拒绝过大结果', async () => {
    const parser = new ObservedParser();
    const below = repeatedTextWorkbook({ rowCount: 4000, copies: 0, text: '汉'.repeat(500), product: true });
    expect(below.resolvedCharacters).toBeLessThan(WECHAT_RESULT_LIMITS.resolvedCharacters);
    const result = await parser.parse(zip(below.parts));
    const bytes = serialize({ result }).byteLength;
    expect(bytes).toBeLessThanOrEqual(WECHAT_RESULT_LIMITS.resultBytes);
    expect(bytes).toBeGreaterThan(WECHAT_RESULT_LIMITS.resultBytes * 0.8);
    const above = repeatedTextWorkbook({ rowCount: 5000, copies: 0, text: '汉'.repeat(500), product: true });
    expect(above.resolvedCharacters).toBeLessThan(WECHAT_RESULT_LIMITS.resolvedCharacters);
    expect(await code(parser, above.parts)).toBe('RESOURCE_LIMIT');
    expect(parser.messageKinds).toEqual(['result', 'RESOURCE_LIMIT']);
    expect(parser.workers.at(-1)!.threadId).toBe(-1);
    const ascii = repeatedTextWorkbook({ rowCount: 5000, copies: 0, text: 'x'.repeat(500), product: true });
    expect((await parser.parse(zip(ascii.parts))).summary.ready).toBe(5000);
  }, 30000);

  it('合法额外列和共享文本保持原文，不靠丢弃raw或截断值压低结果', async () => {
    const { parts } = repeatedTextWorkbook({ rowCount: 4, copies: 20, text: '汉'.repeat(8192) });
    const result = await new WechatBillParser().parse(zip(parts));
    expect(result.summary.ready).toBe(4);
    for (const row of result.rows) {
      expect(Object.keys(row.raw)).toHaveLength(31);
      expect(row.raw['L']).toBe('汉'.repeat(8192));
      expect(row.raw['AE']).toBe('汉'.repeat(8192));
    }
  });
});
