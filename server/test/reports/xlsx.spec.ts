import { buildXlsx, DEFAULT_LIMITS, ReportFileLimitError } from '../../src/reports/xlsx-writer.mjs';
import type { ReportModel } from '../../src/reports/report-model.js';
import { unzipFixture } from '../imports/xlsx-fixture.js';

const zero = { income: '0.00', expense: '0.00', balance: '0.00' };

function model(overrides: Partial<ReportModel> = {}): ReportModel {
  return {
    period: 'month',
    year: 2026,
    month: 12,
    granularity: 'day',
    start: '2026-12-01',
    endInclusive: '2026-12-31',
    generatedAt: '2026-12-31T12:00:00.000Z',
    totals: { income: '1000.00', expense: '26.00', balance: '974.00' },
    categories: [
      { direction: 'income', name: '工资', amount: '1000.00', directionTotal: '1000.00', shareBps: 10000 },
      { direction: 'expense', name: '=SUM(A1)', amount: '10.00', directionTotal: '26.00', shareBps: 3846 },
      { direction: 'expense', name: '+cmd', amount: '3.00', directionTotal: '26.00', shareBps: 1153 },
      { direction: 'expense', name: '-1+1', amount: '2.00', directionTotal: '26.00', shareBps: 769 },
      { direction: 'expense', name: '@cmd', amount: '1.00', directionTotal: '26.00', shareBps: 384 },
      { direction: 'expense', name: '未分类', amount: '10.00', directionTotal: '26.00', shareBps: 3846 },
    ],
    trend: Array.from({ length: 31 }, (_, index) => ({
      bucket: `2026-12-${String(index + 1).padStart(2, '0')}`,
      ...(index === 0 ? { income: '1000.00', expense: '0.00', balance: '1000.00' }
        : index === 30 ? { income: '0.00', expense: '26.00', balance: '-26.00' } : zero),
    })),
    ...overrides,
  };
}

function textOf(parts: Map<string, Buffer>, name: string): string {
  const value = parts.get(name);
  if (!value) throw new Error(`missing part ${name}`);
  return value.toString('utf8');
}

describe('零依赖 XLSX 写入器', () => {
  const bytes = buildXlsx(model());
  const parts = unzipFixture(bytes);

  it('生成可解包的三表工作簿，格式与固定文件名无关', () => {
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
    expect(bytes.length).toBeLessThanOrEqual(DEFAULT_LIMITS.fileBytes);
    expect([...parts.keys()].sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
      'xl/worksheets/sheet3.xml',
    ]);
    const workbook = textOf(parts, 'xl/workbook.xml');
    expect(workbook).toContain('name="汇总"');
    expect(workbook).toContain('name="分类"');
    expect(workbook).toContain('name="趋势"');
    const types = textOf(parts, '[Content_Types].xml');
    expect(types).toContain('spreadsheetml.sheet.main+xml');
    expect(types.match(/worksheet\+xml/g)).toHaveLength(3);
    expect(types).not.toContain('macro');
  });

  it('所有数据单元格都是文本，分类名即使以 = + - @ 开头也不会变成公式', () => {
    const sheet2 = textOf(parts, 'xl/worksheets/sheet2.xml');
    const cells = sheet2.match(/<c [^>]*>/g) ?? [];
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((cell) => cell.includes('t="inlineStr"'))).toBe(true);
    for (const name of ['=SUM(A1)', '+cmd', '-1+1', '@cmd', '未分类']) expect(sheet2).toContain(name);
    for (const sheet of ['sheet1', 'sheet2', 'sheet3']) {
      const xml = textOf(parts, `xl/worksheets/${sheet}.xml`);
      expect(xml).not.toMatch(/<f[\s>]/);
      expect(xml).not.toMatch(/<hyperlink[\s>]/);
    }
    for (const value of parts.values()) expect(value.toString('utf8')).not.toContain('TargetMode="External"');
  });

  it('分类名中的 XML 特殊字符被转义后仍按原文保存', () => {
    const escaped = buildXlsx(model({ categories: [
      { direction: 'expense', name: '<午餐 & "晚餐" \'夜宵\'', amount: '1.00', directionTotal: '1.00', shareBps: 10000 },
    ] }));
    const sheet2 = textOf(unzipFixture(escaped), 'xl/worksheets/sheet2.xml');
    expect(sheet2).toContain('&lt;午餐 &amp; &quot;晚餐&quot; &apos;夜宵&apos;');
    expect(sheet2).not.toContain('<午餐');
  });

  it.each([
    ['_x0041_', '_x005F_x0041_'],
    ['_x005F_x0041_', '_x005F_x005F_x005F_x0041_'],
    ['分类\uFFFE\uFFFF', '分类_xFFFE__xFFFF_'],
  ])('Excel 解码后保留分类名 %j', (name, encoded) => {
    const bytes = buildXlsx(model({ categories: [
      { direction: 'expense', name, amount: '1.00', directionTotal: '1.00', shareBps: 10000 },
    ] }));
    const sheet = textOf(unzipFixture(bytes), 'xl/worksheets/sheet2.xml');
    expect(sheet).toContain(`<c r="B2" t="inlineStr"><is><t xml:space="preserve">${encoded}</t></is></c>`);
  });

  it('汇总与趋势保留金额文本、生成时间和负结余', () => {
    const summary = textOf(parts, 'xl/worksheets/sheet1.xml');
    expect(summary).toContain('月度 2026-12');
    expect(summary).toContain('2026-12-01 至 2026-12-31');
    expect(summary).toContain('2026-12-31T12:00:00.000Z');
    expect(summary).toContain('1000.00');
    expect(summary).toContain('26.00');
    expect(summary).toContain('974.00');
    const trend = textOf(parts, 'xl/worksheets/sheet3.xml');
    expect(trend.match(/<row /g)).toHaveLength(32);
    expect(trend).toContain('-26.00');
  });

  it('空分类仍保留表头，空周期仍输出完整零节点', () => {
    const empty = buildXlsx(model({
      totals: zero,
      categories: [],
      trend: Array.from({ length: 31 }, (_, index) => ({
        bucket: `2026-12-${String(index + 1).padStart(2, '0')}`, ...zero,
      })),
    }));
    const emptyParts = unzipFixture(empty);
    const categories = textOf(emptyParts, 'xl/worksheets/sheet2.xml');
    expect(categories.match(/<row /g)).toHaveLength(1);
    expect(categories).toContain('分类名称');
    expect(textOf(emptyParts, 'xl/worksheets/sheet3.xml').match(/<row /g)).toHaveLength(32);
  });

  it('极大合计按原始文本写入，不转浮点也不截断', () => {
    const large = buildXlsx(model({
      totals: { income: '99999999999999.99', expense: '0.01', balance: '99999999999999.98' },
    }));
    const summary = textOf(unzipFixture(large), 'xl/worksheets/sheet1.xml');
    expect(summary).toContain('99999999999999.99');
    expect(summary).toContain('99999999999999.98');
  });

  it('相同模型生成确定性字节', () => {
    expect(buildXlsx(model()).equals(buildXlsx(model()))).toBe(true);
  });

  it('超过分类行、Excel 行或文件字节上限时明确失败，不截断', () => {
    const tooManyCategories = model({
      categories: Array.from({ length: DEFAULT_LIMITS.categoryRows + 1 }, (_, index) => ({
        direction: 'expense' as const, name: `分类${index}`, amount: '0.01',
        directionTotal: '10.01', shareBps: 1,
      })),
    });
    expect(() => buildXlsx(tooManyCategories)).toThrow(ReportFileLimitError);
    expect(() => buildXlsx(model(), { rows: 10 })).toThrow(ReportFileLimitError);
    expect(() => buildXlsx(model(), { fileBytes: 100 })).toThrow(ReportFileLimitError);
  });

  it('拒绝 XML 无法表示的字符，而不是静默改写用户文本', () => {
    expect(() => buildXlsx(model({
      categories: [{
        direction: 'expense', name: '控制\u0000字符', amount: '1.00', directionTotal: '1.00', shareBps: 10000,
      }],
    }))).toThrow('XML cannot represent');
  });
});
