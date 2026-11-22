import {
  buildPdf, PdfLimitError, PdfUnsupportedTextError, PDF_LIMITS, TITLE,
} from '../../src/reports/pdf-writer.mjs';
import { pdfText, readPdf } from './pdf-fixture.mjs';

const zero = { income: '0.00', expense: '0.00', balance: '0.00' };

function monthReport(overrides = {}) {
  return {
    period: 'month', year: 2026, month: 12, granularity: 'day',
    start: '2026-12-01', endInclusive: '2026-12-31',
    generatedAt: '2026-12-31T12:00:00.000Z',
    totals: { income: '1000.00', expense: '26.00', balance: '974.00' },
    categories: [
      { direction: 'income', name: '工资', amount: '1000.00', directionTotal: '1000.00', shareBps: 10000 },
      { direction: 'expense', name: '餐饮', amount: '10.00', directionTotal: '26.00', shareBps: 3846 },
      { direction: 'expense', name: '未分类', amount: '16.00', directionTotal: '26.00', shareBps: 6154 },
    ],
    trend: Array.from({ length: 31 }, (_, index) => ({
      bucket: `2026-12-${String(index + 1).padStart(2, '0')}`,
      income: index === 0 ? '1000.00' : '0.00',
      expense: index === 30 ? '26.00' : '0.00',
      balance: index === 0 ? '1000.00' : index === 30 ? '-26.00' : '0.00',
    })),
    ...overrides,
  };
}

function yearReport(overrides = {}) {
  return monthReport({
    period: 'year', year: 2026, month: undefined, granularity: 'month',
    start: '2026-01-01', endInclusive: '2026-12-31',
    trend: Array.from({ length: 12 }, (_, index) => ({ bucket: `2026-${String(index + 1).padStart(2, '0')}`, ...zero })),
    ...overrides,
  });
}

describe('受限 PDF 报表渲染', () => {
  it('生成可被解析的 PDF，包含中文标题、汇总与分类', async () => {
    const bytes = await buildPdf(monthReport());
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(bytes.subarray(-6).toString('latin1').trim()).toBe('%%EOF');
    expect(bytes.length).toBeLessThanOrEqual(PDF_LIMITS.fileBytes);
    const text = pdfText(bytes);
    expect(text).toContain(TITLE);
    expect(text).toContain('周期：月度 2026-12');
    expect(text).toContain('起止业务日：2026-12-01 至 2026-12-31');
    expect(text).toContain('收入(元)：1000.00');
    expect(text).toContain('支出(元)：26.00');
    expect(text).toContain('结余(元)：974.00');
    expect(text).toContain('工资');
    expect(text).toContain('餐饮');
    expect(text).toContain('未分类');
  });

  it('金额与占比按规范文本原样写出，不重新计算', async () => {
    const text = pdfText(await buildPdf(monthReport()));
    expect(text).toContain('1000.00');
    expect(text).toContain('26.00');
    expect(text).toContain('974.00');
    expect(text).toContain('100.00%');
    expect(text).toContain('38.46%');
    expect(text).toContain('61.54%');
  });

  it('极大金额与负结余保留最后一分', async () => {
    const text = pdfText(await buildPdf(yearReport({
      totals: { income: '9999999999999.99', expense: '9999999999999.99', balance: '-0.01' },
      categories: [{
        direction: 'expense', name: '极大金额', amount: '9999999999999.99',
        directionTotal: '9999999999999.99', shareBps: 10000,
      }],
    })));
    expect(text).toContain('9999999999999.99');
    expect(text).toContain('-0.01');
  });

  it('月度趋势按业务日、年度按月份给出表头', async () => {
    expect(pdfText(await buildPdf(monthReport()))).toContain('业务日');
    const yearly = pdfText(await buildPdf(yearReport()));
    expect(yearly).toContain('月份');
    expect(yearly).toContain('2026-01');
    expect(yearly).toContain('2026-12');
  });

  it('空分类保留表头并给出空状态说明，不伪造数据', async () => {
    const bytes = await buildPdf(monthReport({
      totals: zero, categories: [],
      trend: Array.from({ length: 31 }, (_, index) => ({ bucket: `2026-12-${String(index + 1).padStart(2, '0')}`, ...zero })),
    }));
    const text = pdfText(bytes);
    expect(text).toContain('分类名称');
    expect(text).toContain('本周期没有分类数据');
    expect(text).toContain('0.00');
  });

  it('长分类名换行且不截断，多页重复表头', async () => {
    const name = '餐饮与外卖超长分类名称示例_长文本换行测试';
    const categories = Array.from({ length: 400 }, (_, index) => ({
      direction: index % 2 === 0 ? 'expense' : 'income',
      name: `${name}${index}`,
      amount: '1234567890123.45',
      directionTotal: '9999999999999.99',
      shareBps: 1234,
    }));
    const bytes = await buildPdf(yearReport({ categories }));
    const doc = readPdf(bytes);
    expect(doc.pages.length).toBeGreaterThan(2);

    // Every category page that continues the table repeats the full header row.
    const categoryPages = doc.pages.filter((page) => page.text.includes('分类名称'));
    expect(categoryPages.length).toBeGreaterThan(1);
    for (const page of categoryPages) {
      expect(page.text).toContain('收支方向');
      expect(page.text).toContain('分类金额(元)');
      expect(page.text).toContain('同方向总额(元)');
      expect(page.text).toContain('占比');
    }

    // The last page is the trend table and keeps its own header.
    const last = doc.pages[doc.pages.length - 1];
    expect(last).toBeDefined();
    expect(last!.text).toContain('月份');
    expect(last!.text).toContain('结余(元)');

    const all = pdfText(bytes);
    expect(all).toContain(`${name}0`);
    expect(all).toContain(`${name}399`);
    // Every row keeps its amount intact; nothing is clipped to an ellipsis.
    expect(all).not.toContain('…');
  });

  it('每页带页码与周期页脚', async () => {
    const doc = readPdf(await buildPdf(yearReport({
      categories: Array.from({ length: 300 }, (_, index) => ({
        direction: 'expense', name: `分类${index}`, amount: '1.00', directionTotal: '300.00', shareBps: 33,
      })),
    })));
    const total = doc.pages.length;
    expect(total).toBeGreaterThan(1);
    doc.pages.forEach((page, index) => {
      expect(page.text).toContain(`第 ${index + 1} 页 / 共 ${total} 页`);
      expect(page.text).toContain(`${TITLE} · 年度 2026`);
    });
  });

  it('以 = + - @ 开头的分类名按原文写出，不产生公式或链接', async () => {
    const names = ['=SUM(A1)', '+cmd', '-1+1', '@cmd'];
    const bytes = await buildPdf(monthReport({
      categories: names.map((name) => ({
        direction: 'expense', name, amount: '1.00', directionTotal: '4.00', shareBps: 2500,
      })),
    }));
    const text = pdfText(bytes);
    for (const name of names) expect(text).toContain(name);
    // A PDF carries no spreadsheet formulas or external actions at all.
    expect(bytes.toString('latin1')).not.toMatch(/\/JS\b|\/JavaScript\b|\/Launch\b|\/URI\b|\/EmbeddedFile\b/);
  });

  it('字体不覆盖的字符使渲染失败，不产出缺字文件', async () => {
    await expect(buildPdf(monthReport({
      categories: [{
        direction: 'expense', name: 'emoji🍜', amount: '1.00', directionTotal: '1.00', shareBps: 10000,
      }],
    }))).rejects.toBeInstanceOf(PdfUnsupportedTextError);
  });

  it('页面数超过上限时拒绝，不返回截断文件', async () => {
    await expect(buildPdf(yearReport({
      categories: Array.from({ length: 400 }, (_, index) => ({
        direction: 'expense', name: `分类${index}`, amount: '1.00', directionTotal: '400.00', shareBps: 25,
      })),
    }), { pages: 3 })).rejects.toBeInstanceOf(PdfLimitError);
  });

  it('输出字节超过上限时拒绝，不返回截断文件', async () => {
    await expect(buildPdf(monthReport(), { fileBytes: 1_000 })).rejects.toBeInstanceOf(PdfLimitError);
  });

  it('单行高于一页时明确失败，不把内容画到页边之外', async () => {
    // Category names are capped at 32 characters by the API, so this guard only
    // fires for a malformed model. It must still fail instead of clipping.
    await expect(buildPdf(monthReport({
      categories: [{
        direction: 'expense', name: '长'.repeat(4_000), amount: '1.00',
        directionTotal: '1.00', shareBps: 10000,
      }],
    }))).rejects.toBeInstanceOf(PdfLimitError);
  });

  it('模型结构不合法时按失败处理', async () => {
    await expect(buildPdf(monthReport({ period: 'week' }))).rejects.toThrow('Unexpected report period');
    await expect(buildPdf(monthReport({ trend: [] }))).rejects.toThrow('Unexpected trend length');
    await expect(buildPdf(monthReport({ categories: [{ direction: 'other' }] })))
      .rejects.toThrow('Unexpected category direction');
  });

  it('相同输入产出相同可见内容（金额与排版不随请求变化）', async () => {
    const report = monthReport();
    const first = await buildPdf(report);
    const second = await buildPdf(report);
    expect(pdfText(first)).toBe(pdfText(second));
    // The trailer /ID is derived from the creation timestamp by the PDF library,
    // so whole-file equality is not claimed; the visible content is.
    expect(readPdf(first).pages.length).toBe(readPdf(second).pages.length);
  });
});
