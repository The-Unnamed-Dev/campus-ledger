import { crc32, deflateRawSync } from 'node:zlib';

/**
 * Minimal, dependency-free OOXML writer for the #78 report.
 *
 * All data cells are inline strings. The writer never emits formulas, macros,
 * hyperlinks or external relationships, so category text such as `=SUM(A1)`
 * stays literal text. It is intentionally narrow: three fixed sheets, text
 * cells only, no styling beyond a bold title/header row.
 */

export const DEFAULT_LIMITS = Object.freeze({
  rows: 1_050,
  categoryRows: 1_000,
  fileBytes: 2 * 1024 * 1024,
});

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SHEET_NAMES = ['汇总', '分类', '趋势'];
const SUMMARY_ROWS = 7;
const MAX_CELL_CHARS = 32_767;

export class ReportFileLimitError extends Error {
  constructor() {
    super('Report limit exceeded');
    this.name = 'ReportFileLimitError';
    this.code = 'REPORT_LIMIT_EXCEEDED';
  }
}

function unsupportedCellCharacter(codePoint) {
  return !(
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xffff) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

function encodeCellText(value) {
  if (typeof value !== 'string') throw new Error('Report cell must be text');
  if (value.length > MAX_CELL_CHARS) throw new Error('Report cell exceeds the spreadsheet text limit');
  for (const character of value) {
    if (unsupportedCellCharacter(character.codePointAt(0))) {
      throw new Error('Report cell contains a character XML cannot represent');
    }
  }
  // Escape literal ST_Xstring sequences and encode noncharacters accepted by
  // the category API. Match on the original text to avoid escaping our own output.
  return value.replace(/_(?=x[\da-fA-F]{4}_)|[\r\uFFFE\uFFFF]/g, (character) =>
    `_x${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`);
}

function escapeXml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnName(index) {
  let name = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  }
  return name;
}

function cellXml(value, row, column, style) {
  return `<c r="${columnName(column)}${row}" t="inlineStr"${style === 0 ? '' : ` s="${style}"`}>` +
    `<is><t xml:space="preserve">${escapeXml(encodeCellText(value))}</t></is></c>`;
}

function rowXml(row, values, style = 0) {
  const cells = values
    .map((value, column) => (value === null || value === undefined ? '' : cellXml(value, row, column, style)))
    .join('');
  return `<row r="${row}">${cells}</row>`;
}

function sheetXml(rows, widths) {
  const columns = widths
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
    .join('');
  const lastColumn = columnName(widths.length - 1);
  return `${XML_DECL}<worksheet xmlns="${MAIN}">` +
    `<dimension ref="A1:${lastColumn}${rows.length}"/>` +
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    `<cols>${columns}</cols><sheetData>${rows.join('')}</sheetData></worksheet>`;
}

function directionLabel(direction) {
  return direction === 'income' ? '收入' : '支出';
}

function percent(shareBps) {
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > 10_000) {
    throw new Error('Unexpected share basis points');
  }
  return `${Math.trunc(shareBps / 100)}.${String(shareBps % 100).padStart(2, '0')}%`;
}

function summaryRows(report) {
  const periodValue = report.period === 'month'
    ? `月度 ${report.year}-${String(report.month).padStart(2, '0')}`
    : report.period === 'year'
      ? `年度 ${report.year}`
      : `区间 ${report.start} 至 ${report.endInclusive}`;
  return [
    rowXml(1, ['青禾记账统计报表'], 1),
    rowXml(2, ['周期', periodValue]),
    rowXml(3, ['起止业务日', `${report.start} 至 ${report.endInclusive}`]),
    rowXml(4, ['生成时间(UTC)', report.generatedAt]),
    rowXml(5, ['收入(元)', report.totals.income]),
    rowXml(6, ['支出(元)', report.totals.expense]),
    rowXml(7, ['结余(元)', report.totals.balance]),
  ];
}

function categoryRows(report) {
  const rows = [rowXml(1, ['收支方向', '分类名称', '分类金额(元)', '同方向总额(元)', '占比'], 1)];
  report.categories.forEach((item, index) => {
    rows.push(rowXml(index + 2, [
      directionLabel(item.direction), item.name, item.amount, item.directionTotal, percent(item.shareBps),
    ]));
  });
  return rows;
}

function trendRows(report) {
  const rows = [rowXml(1, [report.granularity === 'day' ? '业务日' : '月份', '收入(元)', '支出(元)', '结余(元)'], 1)];
  report.trend.forEach((item, index) => {
    rows.push(rowXml(index + 2, [item.bucket, item.income, item.expense, item.balance]));
  });
  return rows;
}

function workbookParts(report) {
  const sheets = [
    sheetXml(summaryRows(report), [24, 40]),
    sheetXml(categoryRows(report), [10, 28, 18, 18, 10]),
    sheetXml(trendRows(report), [12, 18, 18, 18]),
  ];
  const worksheetOverrides = SHEET_NAMES
    .map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ` +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
    .join('');
  const sheetEntries = SHEET_NAMES
    .map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('');
  const worksheetRelationships = SHEET_NAMES
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="${DOC_REL}/worksheet" ` +
      `Target="worksheets/sheet${index + 1}.xml"/>`)
    .join('');

  return new Map([
    ['[Content_Types].xml', `${XML_DECL}<Types xmlns="${CONTENT_TYPES}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      `${worksheetOverrides}</Types>`],
    ['_rels/.rels', `${XML_DECL}<Relationships xmlns="${REL}">` +
      `<Relationship Id="office" Type="${DOC_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${XML_DECL}<workbook xmlns="${MAIN}" xmlns:r="${DOC_REL}">` +
      `<bookViews><workbookView/></bookViews><sheets>${sheetEntries}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${XML_DECL}<Relationships xmlns="${REL}">${worksheetRelationships}` +
      `<Relationship Id="rId4" Type="${DOC_REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${XML_DECL}<styleSheet xmlns="${MAIN}">` +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
    ['xl/worksheets/sheet1.xml', sheets[0]],
    ['xl/worksheets/sheet2.xml', sheets[1]],
    ['xl/worksheets/sheet3.xml', sheets[2]],
  ]);
}

/** Deterministic ZIP (fixed DOS timestamp, UTF-8 names, deflate). */
function zip(parts) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, value] of parts) {
    const plain = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const data = deflateRawSync(plain);
    const filename = Buffer.from(name, 'utf8');
    const checksum = crc32(plain) >>> 0;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0x0021, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(plain.length, 22);
    header.writeUInt16LE(filename.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, filename, data);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt16LE(0, 12);
    directory.writeUInt16LE(0x0021, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(plain.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt16LE(0, 30);
    directory.writeUInt16LE(0, 32);
    directory.writeUInt16LE(0, 34);
    directory.writeUInt16LE(0, 36);
    directory.writeUInt32LE(0, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);

    offset += header.length + filename.length + data.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(parts.size, 8);
  end.writeUInt16LE(parts.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...local, directory, end]);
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

/**
 * @param {object} report report model produced by buildReportModel
 * @param {{rows?: number, categoryRows?: number, fileBytes?: number}} [limits]
 * @returns {Buffer}
 */
export function buildXlsx(report, limits = DEFAULT_LIMITS) {
  validateReport(report);
  if (report.categories.length > limits.categoryRows) throw new ReportFileLimitError();
  const rows = SUMMARY_ROWS + 1 + report.categories.length + 1 + report.trend.length;
  if (rows > limits.rows) throw new ReportFileLimitError();
  const bytes = zip(workbookParts(report));
  if (bytes.length > limits.fileBytes) throw new ReportFileLimitError();
  return bytes;
}

export { SUMMARY_ROWS, SHEET_NAMES };
