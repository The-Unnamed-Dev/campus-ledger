import PDFDocument from 'pdfkit';
import { create as openFont } from 'fontkit';
import { readFileSync } from 'node:fs';

/**
 * Fixed, plain PDF layout for the #79 report.
 *
 * The renderer consumes exactly the same `ReportModel` the XLSX writer does, so
 * both formats describe one snapshot: no aggregation, rounding or formatting of
 * money happens here. Amounts arrive as canonical two-decimal text and are
 * printed verbatim; nothing in this file performs arithmetic on money.
 *
 * Layout is deliberately narrow: a summary block, one category table and one
 * trend table. Long tables repeat their header on every page, a row never splits
 * across pages, and every page carries a page-number footer.
 */

/** Limits from Spec 06 §4; the worker rechecks them before handing back bytes. */
export const PDF_LIMITS = Object.freeze({
  pages: 200,
  fileBytes: 2 * 1024 * 1024,
});

/** Bundled OFL font: never a system font, never a runtime download. */
const FONT_FILE = new URL('./assets/NotoSansSC-Regular.otf', import.meta.url);

const TITLE = '青禾记账统计报表';
const MARGIN = 40;
const FOOTER_HEIGHT = 26;
const CELL_PADDING = 2;
const EMPTY_CATEGORIES = '本周期没有分类数据';

const CATEGORY_COLUMNS = [
  { label: '收支方向', width: 52, align: 'left' },
  { label: '分类名称', width: 213, align: 'left' },
  { label: '分类金额(元)', width: 100, align: 'right' },
  { label: '同方向总额(元)', width: 100, align: 'right' },
  { label: '占比', width: 50, align: 'right' },
];

const TREND_COLUMNS = [
  { label: '业务日', width: 140, align: 'left' },
  { label: '收入(元)', width: 125, align: 'right' },
  { label: '支出(元)', width: 125, align: 'right' },
  { label: '结余(元)', width: 125, align: 'right' },
];

export class PdfLimitError extends Error {
  constructor() {
    super('Report limit exceeded');
    this.name = 'PdfLimitError';
    this.code = 'REPORT_LIMIT_EXCEEDED';
  }
}

/** Text the bundled font cannot draw must fail loudly instead of becoming tofu. */
export class PdfUnsupportedTextError extends Error {
  constructor() {
    super('Report text is not covered by the bundled font');
    this.name = 'PdfUnsupportedTextError';
    this.code = 'REPORT_UNSUPPORTED_TEXT';
  }
}

let fontBytes;
let fontCoverage;

function loadFont() {
  fontBytes ??= readFileSync(FONT_FILE);
  fontCoverage ??= new Set(openFont(fontBytes).characterSet);
  return fontBytes;
}

function assertCovered(value) {
  if (typeof value !== 'string') throw new Error('Report cell must be text');
  loadFont();
  for (const character of value) {
    if (!fontCoverage.has(character.codePointAt(0))) throw new PdfUnsupportedTextError();
  }
}

function percent(shareBps) {
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > 10_000) {
    throw new Error('Unexpected share basis points');
  }
  return `${Math.trunc(shareBps / 100)}.${String(shareBps % 100).padStart(2, '0')}%`;
}

function periodText(report) {
  if (report.period === 'month') return `月度 ${report.year}-${String(report.month).padStart(2, '0')}`;
  if (report.period === 'year') return `年度 ${report.year}`;
  return `区间 ${report.start} 至 ${report.endInclusive}`;
}

function validateReport(report) {
  if (!report || typeof report !== 'object') throw new Error('Missing report model');
  if (report.period !== 'month' && report.period !== 'year' && report.period !== 'range') {
    throw new Error('Unexpected report period');
  }
  if (report.period !== 'range' && !Number.isInteger(report.year)) throw new Error('Unexpected report year');
  if (report.period === 'month' && !Number.isInteger(report.month)) throw new Error('Unexpected report month');
  if (report.granularity !== 'day' && report.granularity !== 'month') {
    throw new Error('Unexpected report granularity');
  }
  if (!report.totals || typeof report.totals !== 'object') throw new Error('Missing report totals');
  if (!Array.isArray(report.categories) || !Array.isArray(report.trend)) throw new Error('Malformed report model');
  if (report.period === 'month' && (report.trend.length < 28 || report.trend.length > 31)) {
    throw new Error('Unexpected trend length');
  }
  if (report.period === 'year' && report.trend.length !== 12) throw new Error('Unexpected trend length');
  // 区间导出：日桶最多 92 行（约一季度），月桶最多 36 行（三年上限）。
  if (report.period === 'range' && (report.trend.length < 1 || report.trend.length > 92)) {
    throw new Error('Unexpected trend length');
  }
  for (const item of report.categories) {
    if (item.direction !== 'income' && item.direction !== 'expense') throw new Error('Unexpected category direction');
  }
}

function summaryPairs(report) {
  return [
    ['周期', periodText(report)],
    ['起止业务日', `${report.start} 至 ${report.endInclusive}`],
    ['生成时间(UTC)', report.generatedAt],
    ['收入(元)', report.totals.income],
    ['支出(元)', report.totals.expense],
    ['结余(元)', report.totals.balance],
  ];
}

function categoryValues(item) {
  return [
    item.direction === 'income' ? '收入' : '支出',
    item.name,
    item.amount,
    item.directionTotal,
    percent(item.shareBps),
  ];
}

function trendValues(item) {
  return [item.bucket, item.income, item.expense, item.balance];
}

/** Every string that will be drawn, for one coverage check before rendering. */
function allStrings(report) {
  const strings = [TITLE, EMPTY_CATEGORIES, trendColumnLabel(report)];
  for (const pair of summaryPairs(report)) strings.push(pair[0], pair[1], `${pair[0]}：${pair[1]}`);
  for (const column of [...CATEGORY_COLUMNS, ...TREND_COLUMNS]) strings.push(column.label);
  for (const item of report.categories) strings.push(...categoryValues(item));
  for (const item of report.trend) strings.push(...trendValues(item));
  return strings;
}

function trendColumnLabel(report) {
  return report.granularity === 'day' ? '业务日' : '月份';
}

/**
 * Draws one table and returns the y coordinate after its last row. A header is
 * redrawn at the top of every page so a wrapped row never loses its columns.
 */
function drawTable(doc, { columns, rows, startY, fontSize, bottom, addPage }) {
  const left = MARGIN;
  const tableWidth = columns.reduce((sum, column) => sum + column.width, 0);

  const drawHeader = (y) => {
    doc.fontSize(fontSize).fillColor('#000000');
    let x = left;
    for (const column of columns) {
      doc.text(column.label, x, y, { width: column.width - CELL_PADDING * 2, align: column.align, lineBreak: false });
      x += column.width;
    }
    doc.moveTo(left, y + fontSize + 4).lineTo(left + tableWidth, y + fontSize + 4)
      .lineWidth(0.5).strokeColor('#000000').stroke();
    return y + fontSize + 10;
  };

  let y = drawHeader(startY);
  for (const values of rows) {
    let height = 0;
    const cells = values.map((value, index) => {
      const width = columns[index].width - CELL_PADDING * 2;
      const cellHeight = doc.fontSize(fontSize).heightOfString(value, { width });
      height = Math.max(height, cellHeight);
      return { value, width, align: columns[index].align };
    });
    // A row taller than one page cannot be paginated without splitting a cell, so
    // refuse it instead of drawing it off the page edge.
    if (height > bottom - MARGIN) throw new PdfLimitError();
    if (y + height > bottom) {
      addPage();
      y = drawHeader(MARGIN);
    }
    let x = left;
    for (const cell of cells) {
      doc.fontSize(fontSize).fillColor('#000000');
      doc.text(cell.value, x, y, { width: cell.width, align: cell.align });
      x += cell.width + CELL_PADDING * 2;
    }
    y += height + 4;
  }
  return y;
}

function renderDocument(doc, report, limits) {
  const left = MARGIN;
  const contentWidth = doc.page.width - MARGIN * 2;
  const bottom = doc.page.height - MARGIN - FOOTER_HEIGHT;
  const addPage = () => {
    doc.addPage();
    if (doc.bufferedPageRange().count > limits.pages) throw new PdfLimitError();
  };

  doc.fontSize(16).fillColor('#000000').text(TITLE, left, MARGIN, { width: contentWidth });

  let y = doc.y + 10;
  for (const [label, value] of summaryPairs(report)) {
    doc.fontSize(9).text(`${label}：${value}`, left, y, { width: contentWidth });
    y = doc.y + 1;
  }

  y += 12;
  doc.fontSize(11).text('分类', left, y, { width: contentWidth });
  const afterCategories = drawTable(doc, {
    columns: CATEGORY_COLUMNS,
    rows: report.categories.map(categoryValues),
    startY: doc.y + 6,
    fontSize: 8,
    bottom,
    addPage,
  });
  if (report.categories.length === 0) {
    doc.fontSize(8).fillColor('#000000').text(EMPTY_CATEGORIES, left, afterCategories, { width: contentWidth });
  }

  addPage();
  doc.fontSize(11).fillColor('#000000').text('趋势', left, MARGIN, { width: contentWidth });
  drawTable(doc, {
    columns: TREND_COLUMNS.map((column, index) =>
      (index === 0 ? { ...column, label: trendColumnLabel(report) } : column)),
    rows: report.trend.map(trendValues),
    startY: doc.y + 6,
    fontSize: 9,
    bottom,
    addPage,
  });

  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    const footerY = doc.page.height - MARGIN - FOOTER_HEIGHT + 8;
    const width = doc.page.width - MARGIN * 2;
    doc.fontSize(8).fillColor('#000000')
      .text(`${TITLE} · ${periodText(report)}`, MARGIN, footerY,
        { width: width / 2, align: 'left', lineBreak: false });
    doc.fontSize(8).fillColor('#000000')
      .text(`第 ${index + 1} 页 / 共 ${range.count} 页`, MARGIN + width / 2, footerY,
        { width: width / 2, align: 'right', lineBreak: false });
  }
  doc.flushPages();
}

function render(report, limits) {
  return new Promise((resolve, reject) => {
    let doc;
    try {
      doc = new PDFDocument({
        size: 'A4',
        margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
        bufferPages: true,
        info: { Title: `${TITLE} ${periodText(report)}`, Creator: TITLE },
      });
    } catch {
      reject(new Error('PDF document could not be created'));
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      // A destroyed document never emits `end`; settle here so the caller sees a
      // failure instead of waiting for the generation budget to expire.
      doc.destroy();
      reject(error);
    };

    doc.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limits.fileBytes) {
        fail(new PdfLimitError());
        return;
      }
      chunks.push(chunk);
    });
    doc.on('error', () => fail(new Error('PDF rendering failed')));
    doc.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    try {
      doc.registerFont('report', loadFont());
      doc.font('report');
      renderDocument(doc, report, limits);
      if (!settled) doc.end();
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * @param {object} report report model produced by buildReportModel
 * @param {{pages?: number, fileBytes?: number}} [limits]
 * @returns {Promise<Buffer>}
 */
export async function buildPdf(report, limits = PDF_LIMITS) {
  validateReport(report);
  // Coverage is checked before the first page is created, so unsupported text can
  // never yield a partially rendered document.
  for (const value of allStrings(report)) assertCovered(value);
  return await render(report, limits);
}

export { TITLE, CATEGORY_COLUMNS, TREND_COLUMNS };
