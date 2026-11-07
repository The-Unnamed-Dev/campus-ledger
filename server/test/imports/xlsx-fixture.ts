import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export type Cell = string | { value: string; type?: string; style?: number; formula?: string } | null;
export const HEADERS = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'];
export const ROW: Cell[] = ['2026-01-02 12:30:45', '商户消费', '示例商户', '午餐', '支出',
  { value: '12.30', type: 'n' }, '零钱', '支付成功', '1000000000000000000000000001', 'ORDER-1', '/'];
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const escape = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** Minimal ZIP writer for adversarial XLSX fixtures, not application parsing code. */
export function zip(parts: Map<string, Buffer | string>, compress = true): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of parts) {
    const plain = Buffer.from(value), data = compress ? deflateRawSync(plain) : plain, filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(compress ? 8 : 0, 8);
    header.writeUInt32LE(crc32(plain), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(plain.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 30);
    directory.writeUInt32LE(offset, 42);
    local.push(header, filename, data);
    central.push(directory, filename);
    offset += header.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.size, 8);
  end.writeUInt16LE(parts.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function unzipFixture(bytes: Buffer): Map<string, Buffer> {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const parts = new Map<string, Buffer>();
  let offset = bytes.readUInt32LE(end + 16);
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index++) {
    const size = bytes.readUInt32LE(offset + 20), method = bytes.readUInt16LE(offset + 10);
    const nameLength = bytes.readUInt16LE(offset + 28), extraLength = bytes.readUInt16LE(offset + 30), commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString();
    const start = bytes.readUInt32LE(offset + 42);
    const dataStart = start + 30 + bytes.readUInt16LE(start + 26) + bytes.readUInt16LE(start + 28);
    const data = bytes.subarray(dataStart, dataStart + size);
    parts.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return parts;
}

export function column(index: number): string {
  let name = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + (value - 1) % 26) + name;
  return name;
}

function rowXml(cells: Cell[], number: number): string {
  return `<row r="${number}">${cells.map((cell, index) => {
    if (cell === null) return '';
    const c = typeof cell === 'string' ? { value: cell } : cell;
    const type = c.type ?? 'inlineStr';
    return `<c r="${column(index)}${number}" t="${type}" s="${c.style ?? 0}">${c.formula ? `<f>${escape(c.formula)}</f>` : ''}${type === 'inlineStr'
      ? `<is><t>${escape(c.value)}</t></is>` : `<v>${escape(c.value)}</v>`}</c>`;
  }).join('')}</row>`;
}

export function workbook({ rows = [ROW], headers = HEADERS, headerRow = 1, sheetName = '微信明细', date1904 = false }:
  { rows?: Cell[][]; headers?: string[]; headerRow?: number; sheetName?: string; date1904?: boolean } = {}): Map<string, Buffer | string> {
  const prefix = Array.from({ length: headerRow - 1 }, (_, i) => rowXml(i % 2 ? [] : ['导出说明：测试数据'], i + 1)).join('');
  return new Map<string, Buffer | string>([
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'],
    ['_rels/.rels', `<Relationships xmlns="${REL}"><Relationship Id="office" Type="${DOC_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<workbook xmlns="${MAIN}" xmlns:r="${DOC_REL}"><workbookPr date1904="${date1904 ? '1' : '0'}"/><sheets><sheet name="${escape(sheetName)}" sheetId="1" r:id="sheet1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships xmlns="${REL}"><Relationship Id="sheet1" Type="${DOC_REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="styles" Type="${DOC_REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`],
    ['xl/worksheets/sheet1.xml', `<worksheet xmlns="${MAIN}"><dimension ref="A1:${column(headers.length - 1)}${headerRow + rows.length}"/><sheetData>${prefix}${rowXml(headers, headerRow)}${rows.map((r, i) => rowXml(r, headerRow + i + 1)).join('')}</sheetData></worksheet>`],
  ]);
}
