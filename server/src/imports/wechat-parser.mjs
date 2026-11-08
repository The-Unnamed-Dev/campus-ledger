import { posix } from 'node:path';
import yauzl from 'yauzl';
import sax from 'sax';
import { crc32 } from 'node:zlib';
import { serialize } from 'node:v8';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
export const WECHAT_RESULT_LIMITS = Object.freeze({ resolvedCharacters: 4 * 1024 * 1024, resultBytes: 16 * 1024 * 1024 });
const LIMITS = { entries: 128, expanded: 64 * 1024 * 1024, part: 32 * 1024 * 1024,
  sheets: 8, rows: 10256, cells: 250000, text: 8192, strings: 150000, stringChars: 4 * 1024 * 1024 };
const HEADERS = {
  '交易时间': 'time', '交易类型': 'type', '交易对方': 'merchant', '商品': 'product',
  '商品说明': 'product', '收/支': 'direction', '收支': 'direction', '金额(元)': 'amount',
  '支付方式': 'payment', '当前状态': 'status', '交易单号': 'transactionId',
  '商户单号': 'merchantOrderId', '备注': 'remark',
};
const REQUIRED = ['time', 'type', 'merchant', 'direction', 'amount', 'status', 'transactionId'];
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const nonempty = (value) => value.trim() !== '';
const optional = (value) => !value || value.trim() === '/' || !nonempty(value) ? null : value.trim().normalize('NFC');

function uint32(value, fallback, code = 'UNSUPPORTED_FORMAT') {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    fail(code);
  }
  const token = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!/^[0-9]+$/.test(token)) fail(code);
  const number = Number(token);
  if (!Number.isInteger(number) || number > 4294967295) fail(code);
  return number;
}

// Decode one ST_Xstring value once. Replacement text is never scanned again.
function xstring(value) {
  const decoded = value.replace(/_x([0-9a-fA-F]{4})_/g, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  if (!decoded.isWellFormed()) fail('INVALID_FILE');
  return decoded;
}

function xml(buffer, open, text, close, rootName, rootNamespace = MAIN) {
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { fail('INVALID_FILE'); }
  // Never accept a DTD, even when the XML library would only emit it as data.
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) fail('UNSAFE_WORKBOOK');
  const parser = sax.parser(true, { xmlns: true, strictEntities: true, position: false });
  const stack = [];
  let rootSeen = false;
  parser.onopentag = (node) => {
    if (!stack.length) {
      if (rootSeen) fail('INVALID_FILE');
      rootSeen = true;
      if (rootName && (node.local !== rootName || node.uri !== rootNamespace)) fail('UNSUPPORTED_FORMAT');
    }
    const parent = stack.at(-1), root = stack[0] ?? node;
    stack.push(node);
    open(node, parent, root);
  };
  parser.ontext = text;
  parser.oncdata = text;
  parser.onclosetag = (name) => { close(name, stack.at(-1)); stack.pop(); };
  parser.onerror = () => fail('INVALID_FILE');
  for (let offset = 0; offset < source.length; offset += 8192) parser.write(source.slice(offset, offset + 8192));
  parser.close();
  if (!rootSeen) fail('INVALID_FILE');
}

function attrs(node) {
  return Object.fromEntries(Object.values(node.attributes).map((a) => [a.name, a.value]));
}

async function archive(input) {
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(input,
    { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, value) => error ? reject(error) : resolve(value)));
  const entries = new Map();
  let declared = 0, expanded = 0;
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        try {
          const name = entry.fileName;
          if (entries.size >= LIMITS.entries) fail('RESOURCE_LIMIT');
          if (entries.has(name) || name.includes('\\') || posix.normalize(name) !== name || name.startsWith('/')) fail('INVALID_FILE');
          if ((entry.generalPurposeBitFlag & 1) || ![0, 8].includes(entry.compressionMethod)) fail('UNSUPPORTED_FORMAT');
          if (/vba|externallinks\/|embeddings\/|activex\//i.test(name)) fail('UNSAFE_WORKBOOK');
          if (entry.uncompressedSize > LIMITS.part || (declared += entry.uncompressedSize) > LIMITS.expanded) fail('RESOURCE_LIMIT');
          entries.set(name, entry);
          zip.readEntry();
        } catch (error) { reject(error); }
      });
      zip.readEntry();
    });
  } catch (error) { zip.close(); throw error; }
  const cache = new Map();
  return {
    names: [...entries.keys()],
    close: () => zip.close(),
    async read(name) {
      if (cache.has(name)) return cache.get(name);
      const entry = entries.get(name);
      if (!entry) fail('INVALID_FILE');
      const stream = await new Promise((resolve, reject) => zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value)));
      const chunks = [];
      let bytes = 0, checksum = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        expanded += chunk.length;
        if (bytes > LIMITS.part || expanded > LIMITS.expanded) { stream.destroy(); fail('RESOURCE_LIMIT'); }
        chunks.push(chunk);
        checksum = crc32(chunk, checksum);
      }
      if (checksum !== entry.crc32) fail('INVALID_FILE');
      const result = Buffer.concat(chunks);
      cache.set(name, result);
      return result;
    },
  };
}

function relationships(bytes, base) {
  const result = new Map();
  xml(bytes, (node, parent, root) => {
    if (node.local !== 'Relationship' || node.uri !== REL) return;
    if (parent !== root) fail('INVALID_FILE');
    const a = attrs(node);
    if (a.TargetMode && a.TargetMode !== 'Internal') fail('UNSAFE_WORKBOOK');
    if (!a.Id || !a.Target || !a.Type || result.has(a.Id) || /[\\?#]|^[a-z]+:/i.test(a.Target)) fail('INVALID_FILE');
    const path = posix.normalize(a.Target.startsWith('/') ? a.Target.slice(1) : posix.join(posix.dirname(base), a.Target));
    if (path.startsWith('../') || path === '..') fail('INVALID_FILE');
    result.set(a.Id, { path, type: a.Type });
  }, () => {}, () => {}, 'Relationships', REL);
  return result;
}

const RUN_PROPERTIES = new Set(['rFont', 'charset', 'family', 'b', 'i', 'strike', 'outline',
  'shadow', 'condense', 'extend', 'color', 'sz', 'u', 'vertAlign', 'scheme']);

// CT_Rst: one plain t OR rich-text runs, followed by optional phonetic metadata.
// Track actual element identities so an inner closing tag can never truncate a value.
function stringText(root, onCharacters) {
  const stack = [{ node: root }];
  let value = '', characters = 0, mode = null, tail = false, phoneticProperties = false;
  return {
    get value() { return value; },
    open(node) {
      if (node.uri !== MAIN) fail('INVALID_FILE');
      const parent = stack.at(-1);
      if (parent.node === root) {
        if (node.local === 't') {
          if (mode || tail) fail('INVALID_FILE');
          mode = 'plain';
        } else if (node.local === 'r') {
          if (mode === 'plain' || tail) fail('INVALID_FILE');
          mode = 'rich';
        } else if (node.local === 'rPh') {
          if (phoneticProperties) fail('INVALID_FILE');
          tail = true;
        } else if (node.local === 'phoneticPr') {
          if (phoneticProperties) fail('INVALID_FILE');
          tail = true;
          phoneticProperties = true;
        } else fail('INVALID_FILE');
      } else if (parent.node.local === 'r' || parent.node.local === 'rPh') {
        if (node.local === 'rPr' && parent.node.local === 'r' && !parent.properties && !parent.texts) parent.properties = true;
        else if (node.local === 't' && !parent.texts) parent.texts = 1;
        else fail('INVALID_FILE');
      } else if (parent.node.local !== 'rPr' || !RUN_PROPERTIES.has(node.local)) fail('INVALID_FILE');
      stack.push({ node });
    },
    text(text) {
      const current = stack.at(-1);
      if (current.node.local !== 't') {
        if (nonempty(text)) fail('INVALID_FILE');
        return;
      }
      characters += text.length;
      if (characters > LIMITS.text) fail('RESOURCE_LIMIT');
      onCharacters?.(text.length);
      current.text = (current.text ?? '') + text;
    },
    close(node) {
      const current = stack.pop();
      if (current.node !== node || (['r', 'rPh'].includes(node.local) && !current.texts)) fail('INVALID_FILE');
      if (node.local === 't') {
        const decoded = xstring(current.text ?? '');
        if (stack.at(-1).node.local !== 'rPh') value += decoded;
      }
      return stack.length === 0;
    },
  };
}

function sharedStrings(bytes) {
  const result = [];
  let current = null, total = 0;
  xml(bytes, (node, parent, root) => {
    if (current) { current.open(node); return; }
    if (node.uri !== MAIN) fail('INVALID_FILE');
    if (node.local === 'si' && parent === root) {
      current = stringText(node, (length) => {
        total += length;
        if (total > LIMITS.stringChars) fail('RESOURCE_LIMIT');
      });
    } else if (node !== root) fail('INVALID_FILE');
  }, (text) => {
    if (current) current.text(text);
    else if (nonempty(text)) fail('INVALID_FILE');
  }, (_name, node) => {
    if (current?.close(node)) {
      if (result.length >= LIMITS.strings) fail('RESOURCE_LIMIT');
      result.push(current.value);
      current = null;
    }
  }, 'sst');
  return result;
}

function dateStyles(bytes) {
  const custom = new Map(), dates = new Set(), cells = [], bases = [];
  let formats = null, xfs = null, baseXfs = null;
  xml(bytes, (node, parent, root) => {
    if (node.uri !== MAIN) return;
    const a = attrs(node);
    if (node.local === 'numFmts') {
      if (parent !== root || formats) fail('UNSUPPORTED_FORMAT');
      formats = node;
    }
    if (node.local === 'numFmt') {
      const id = uint32(a.numFmtId);
      if (!formats || parent !== formats || id < 164 || custom.has(id) || a.formatCode === undefined) fail('UNSUPPORTED_FORMAT');
      custom.set(id, a.formatCode);
    }
    if (node.local === 'cellXfs') {
      if (parent !== root || xfs) fail('UNSUPPORTED_FORMAT');
      xfs = node;
    }
    if (node.local === 'cellStyleXfs') {
      if (parent !== root || baseXfs) fail('UNSUPPORTED_FORMAT');
      baseXfs = node;
    }
    if (node.local === 'xf' && (parent === xfs || parent === baseXfs)) {
      const id = uint32(a.numFmtId, 0);
      const base = a.xfId === undefined ? null : uint32(a.xfId);
      if (parent === baseXfs && base !== null) fail('UNSUPPORTED_FORMAT');
      if (a.applyNumberFormat !== undefined && !['0', '1', 'true', 'false'].includes(a.applyNumberFormat)) fail('UNSUPPORTED_FORMAT');
      (parent === xfs ? cells : bases).push({ id, base });
    } else if (node.local === 'xf' && ['cellXfs', 'cellStyleXfs'].includes(parent?.local)) fail('UNSUPPORTED_FORMAT');
  }, () => {}, () => {}, 'styleSheet');
  if ((xfs && !cells.length) || (baseXfs && !bases.length)) fail('UNSUPPORTED_FORMAT');
  for (const { id, base } of [...cells, ...bases]) {
    if ((id >= 164 && !custom.has(id)) || (base !== null && base >= bases.length)) fail('UNSUPPORTED_FORMAT');
  }
  cells.forEach(({ id }, index) => {
    // Read the cell XF's current number format, as Office does. Missing IDs are
    // General (0); a parent style never supplies an inferred date format.
    const format = (custom.get(id) ?? '').replace(/"[^"]*"|\\.|_.|\*./g, '').toLowerCase();
    const calendarTokens = format.replace(/am\/pm|a\/p/g, '');
    const calendarFormat = /^[ymdhs /.:-]+$/.test(calendarTokens)
      && !/y{5}|m{6}|d{5}|h{3}|s{3}/.test(calendarTokens)
      && /[yd]/.test(calendarTokens) && /m/.test(calendarTokens);
    if ((id >= 14 && id <= 22) || calendarFormat) dates.add(index);
  });
  return { dates, count: cells.length || 1 };
}

function sheetRows(bytes, strings, styles, budget) {
  const rows = [];
  let row = null, cell = null, capture = null, inlineText = null, lastRow = 0;
  let sheetData = null, rowNode = null, cellNode = null;
  xml(bytes, (node, parent, root) => {
    if (inlineText) { inlineText.open(node); return; }
    if (capture) fail('INVALID_FILE');
    if (node.uri !== MAIN && row) fail('INVALID_FILE');
    if (node.uri !== MAIN) return;
    const a = attrs(node);
    if (node.local === 'sheetData') {
      if (sheetData || parent !== root) fail('INVALID_FILE');
      sheetData = node;
    }
    if (node.local === 'row') {
      if (!sheetData || parent !== sheetData) fail('INVALID_FILE');
      const number = uint32(a.r, undefined, 'INVALID_FILE');
      if (!Number.isSafeInteger(number) || number <= lastRow) fail('INVALID_FILE');
      if (rows.length >= LIMITS.rows) fail('RESOURCE_LIMIT');
      lastRow = number;
      if (row || number > 1048576) fail('INVALID_FILE');
      row = { number, cells: new Map() };
      rowNode = node;
    }
    if (node.local === 'c') {
      if (!rowNode || parent !== rowNode) fail('INVALID_FILE');
      if (cell || !row || !/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(a.r ?? '') || Number(a.r.replace(/^[A-Z]+/, '')) !== row.number) fail('INVALID_FILE');
      const col = a.r.replace(/\d+$/, '');
      if (row.cells.has(col)) fail('INVALID_FILE');
      if (++budget.cells > LIMITS.cells) fail('RESOURCE_LIMIT');
      cell = { ref: a.r, col, type: a.t ?? 'n', style: uint32(a.s, 0, 'INVALID_FILE'), value: '', formula: false, values: 0, inlines: 0 };
      cellNode = node;
      if (cell.style >= styles.count) fail('INVALID_FILE');
    }
    if (node.local === 'is' && cell) {
      if (parent !== cellNode || cell.type !== 'inlineStr' || ++cell.inlines > 1 || cell.values) fail('INVALID_FILE');
      inlineText = stringText(node);
      return;
    }
    if (['is', 't', 'r', 'rPr', 'rPh', 'phoneticPr'].includes(node.local)) fail('INVALID_FILE');
    if (cell && node.local === 'v') {
      if (parent !== cellNode || ++cell.values > 1 || cell.inlines || cell.type === 'inlineStr') fail('INVALID_FILE');
      capture = node;
    }
    if (cell && node.local === 'f') {
      if (parent !== cellNode) fail('INVALID_FILE');
      cell.formula = true;
    }
  }, (text) => {
    if (inlineText) { inlineText.text(text); return; }
    if (capture && cell) {
      cell.value += text;
      if (cell.value.length > LIMITS.text) fail('RESOURCE_LIMIT');
    } else if (cell && !cell.formula && nonempty(text)) fail('INVALID_FILE');
  }, (_name, node) => {
    if (inlineText) {
      if (inlineText.close(node)) { cell.value = inlineText.value; inlineText = null; }
      return;
    }
    if (node.uri !== MAIN) return;
    if (capture === node) {
      if (cell.type === 'str') cell.value = xstring(cell.value);
      capture = null;
    }
    if (node === cellNode) {
      if (cell.type === 's') {
        const index = uint32(cell.value, undefined, 'INVALID_FILE');
        if (strings[index] === undefined) fail('INVALID_FILE');
        cell.value = strings[index];
      }
      // Charge every reference, including extra columns and non-transaction sheets,
      // before duplicating raw/normalized fields or cloning anything to the parent.
      budget.resolvedCharacters += cell.value.length;
      if (budget.resolvedCharacters > WECHAT_RESULT_LIMITS.resolvedCharacters) fail('RESOURCE_LIMIT');
      row.cells.set(cell.col, cell);
      cell = null;
      cellNode = null;
    }
    if (node === rowNode) { rows.push(row); row = null; rowNode = null; }
  }, 'worksheet');
  return rows;
}

function decimal(value) {
  if (value.length > 80) throw new Error('decimal');
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,2}))?$/.exec(value);
  if (!match) throw new Error('decimal');
  const scale = (match[2] ?? '').length - Number(match[3] ?? '0');
  if (Math.abs(scale) > 30) throw new Error('decimal');
  const integer = BigInt(match[1] + (match[2] ?? ''));
  return scale >= 0 ? [integer, 10n ** BigInt(scale)] : [integer * 10n ** BigInt(-scale), 1n];
}

function money(value, max) {
  const [integer, divisor] = decimal(value.trim().replace(/^[¥￥]\s*/, ''));
  if (integer * 100n % divisor !== 0n) throw new Error('precision');
  const minor = integer * 100n / divisor;
  if (minor < 1n || minor > max) throw new Error('range');
  return minor.toString();
}

function calendar(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\+08:00)?$/.exec(value);
  if (!match || Number(match[1].slice(0, 4)) < 1000) throw new Error('date');
  const iso = `${match[1]}T${match[2]}`;
  const date = new Date(`${iso}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== iso) throw new Error('date');
  return `${iso}+08:00`;
}

function timestamp(cell, styles, date1904) {
  if (cell.type !== 'n') return calendar(cell.value.trim());
  if (!styles.dates.has(cell.style)) throw new Error('date style');
  const [integer, divisor] = decimal(cell.value);
  const day = integer / divisor;
  if ((!date1904 && day === 60n) || day > 3000000n) throw new Error('date');
  const seconds = (integer * 86400n + divisor / 2n) / divisor;
  const residual = integer * 86400n - seconds * divisor;
  // Excel serials have rounding noise. Only accept times provably within 1 ms of a second.
  if ((residual < 0n ? -residual : residual) * 1000n > divisor) throw new Error('date precision');
  const epochDays = date1904 ? 24107n : day < 60n ? 25568n : 25569n;
  const localClock = new Date(Number(seconds - epochDays * 86400n) * 1000).toISOString().slice(0, 19);
  return calendar(localClock);
}

function normalizeRow(row, table, styles, date1904, maxAmount) {
  const raw = Object.fromEntries([...row.cells].map(([col, c]) => [col, c.value]));
  const problems = [];
  const problem = (code, field) => problems.push({ code, ...(field ? { field, cell: table.columns.get(field) + row.number } : {}) });
  const cell = (field) => row.cells.get(table.columns.get(field));
  const value = (field) => cell(field)?.value ?? '';
  for (const c of row.cells.values()) {
    if (c.formula) problems.push({ code: 'FORMULA_NOT_ALLOWED', cell: c.ref });
    if (!['n', 's', 'inlineStr', 'str'].includes(c.type)) problems.push({ code: 'INVALID_CELL_TYPE', cell: c.ref });
  }
  let occurredAt, amountMinor;
  try { occurredAt = timestamp(cell('time') ?? { type: 'str', value: '' }, styles, date1904); }
  catch { problem('INVALID_DATE', 'time'); }
  try {
    if (cell('amount')?.type === 'n' && /^[¥￥]/.test(value('amount').trim())) throw new Error('invalid numeric cell');
    amountMinor = money(value('amount'), maxAmount);
  }
  catch { problem('INVALID_AMOUNT', 'amount'); }
  const directionText = value('direction').trim();
  const direction = directionText === '收入' ? 'income' : directionText === '支出' ? 'expense' : null;
  if (!direction && directionText !== '/') problem('INVALID_DIRECTION', 'direction');
  const type = value('type').trim(), status = value('status').trim();
  if (!type) problem('MISSING_TRANSACTION_TYPE', 'type');
  const transactionId = value('transactionId').trim();
  // eslint-disable-next-line no-control-regex -- check decoded controls before trimming identifiers
  if (!transactionId || transactionId === '/' || transactionId.length > 128 || /\s/.test(transactionId) || /[\x00-\x1f\x7f-\x9f]/.test(value('transactionId'))
    || cell('transactionId')?.type === 'n') problem('INVALID_TRANSACTION_ID', 'transactionId');
  const merchantOrder = cell('merchantOrderId');
  if (merchantOrder?.type === 'n' && nonempty(merchantOrder.value)) problem('UNPROVEN_IDENTIFIER_PRECISION', 'merchantOrderId');
  const merchantOrderId = optional(value('merchantOrderId'));
  // eslint-disable-next-line no-control-regex -- source identifiers cannot contain decoded controls
  if (/[\x00-\x1f\x7f-\x9f]/.test(value('merchantOrderId')) || (merchantOrderId && (merchantOrderId.length > 128 || /\s/.test(merchantOrderId)))) problem('INVALID_MERCHANT_ORDER_ID', 'merchantOrderId');
  const merchant = optional(value('merchant')), product = optional(value('product')), remark = optional(value('remark'));
  const note = [product, remark].filter((v) => v !== null).join('\n') || null;
  // eslint-disable-next-line no-control-regex -- match the ledger merchant control-character constraint
  if ((merchant && [...merchant].length > 100) || /[\x00-\x1f\x7f-\x9f]/.test(value('merchant'))) problem('INVALID_MERCHANT', 'merchant');
  const noteFields = [['product', product], ['remark', remark]].filter(([, text]) => text !== null);
  const invalidNoteFields = new Set(noteFields.filter(([, text]) => text.includes('\0')).map(([field]) => field));
  if (note && [...note].length > 500) {
    const oversized = noteFields.filter(([, text]) => [...text].length > 500);
    for (const [field] of oversized.length ? oversized : noteFields) invalidNoteFields.add(field);
  }
  for (const field of invalidNoteFields) problem('INVALID_NOTE', field);
  let refundAmountMinor = null;
  const refund = /^已退款(?:\([¥￥]?([^()]+)\)|[¥￥]?(.+))$/.exec(status);
  const isRefund = type.endsWith('-退款') || status.includes('退款');
  if (refund) {
    try {
      refundAmountMinor = money(refund[1] ?? refund[2], maxAmount);
      if (amountMinor && BigInt(refundAmountMinor) > BigInt(amountMinor)) throw new Error('refund exceeds amount');
    } catch { problem('INVALID_REFUND_AMOUNT', 'status'); }
  }
  const refundStatus = refund !== null || ['已退款', '退款成功', '已全额退款', '已部分退款', '退款处理中'].includes(status);
  const normalStatus = direction === 'income' ? status === '已存入零钱'
    : ['支付成功', '已转账', '对方已收钱'].includes(status);
  if (!(isRefund ? refundStatus : normalStatus)) problem('UNSUPPORTED_STATUS', 'status');
  const invalid = problems.length > 0;
  if (!invalid && isRefund) problem('REFUND_CONFIRMATION_REQUIRED');
  if (!invalid && directionText === '/') problem('NEUTRAL_CONFIRMATION_REQUIRED');
  return {
    kind: invalid ? 'invalid' : problems.length ? 'needs_confirmation' : 'ready',
    source: { sheet: table.sheet, row: row.number }, raw,
    sourceTime: invalid && !problems.some((p) => p.field === 'time' || p.cell === table.columns.get('time') + row.number)
      ? (occurredAt ?? null) : null,
    normalized: invalid ? null : { occurredAt, occurredOn: occurredAt.slice(0, 10), direction,
      amountMinor, refundAmountMinor, transactionType: type, status, merchant, product, remark, note,
      paymentMethod: optional(value('payment')), transactionId, merchantOrderId },
    problems,
  };
}

/** #64: a bounded adapter for the recognized WeChat detail-table vocabulary. No ledger writes. */
export async function parseWechatWorkbook(input, { maxAmountMinor }) {
  let files;
  try {
    files = await archive(input);
    if (!files.names.includes('[Content_Types].xml')) fail('UNSUPPORTED_FORMAT');
    const contentTypes = new Map();
    xml(await files.read('[Content_Types].xml'), (node, parent, root) => {
      const a = attrs(node);
      if (/macroEnabled|vbaProject|externalLink|oleObject|activeX/i.test(a.ContentType ?? '')) fail('UNSAFE_WORKBOOK');
      if (node.local === 'Override') {
        if (node.uri !== CONTENT_TYPES || parent !== root) fail('INVALID_FILE');
        if (!a.PartName || !a.ContentType || contentTypes.has(a.PartName)) fail('INVALID_FILE');
        contentTypes.set(a.PartName, a.ContentType);
      }
    }, () => {}, () => {}, 'Types', CONTENT_TYPES);
    // Validate every relationship part, including parts the adapter never follows.
    for (const name of files.names.filter((n) => n.endsWith('.rels'))) {
      const base = name === '_rels/.rels' ? '' : name.replace(/(^|\/)_rels\//, '$1').replace(/\.rels$/, '');
      relationships(await files.read(name), base);
    }
    const rootRels = relationships(await files.read('_rels/.rels'), '');
    const office = [...rootRels.values()].filter((r) => r.type === `${DOC_REL}/officeDocument`);
    if (office.length !== 1) fail('UNSUPPORTED_FORMAT');
    const workbookPath = office[0].path;
    if (contentTypes.get('/' + workbookPath) !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml') fail('UNSUPPORTED_FORMAT');
    const relsPath = posix.join(posix.dirname(workbookPath), '_rels', posix.basename(workbookPath) + '.rels');
    const rels = relationships(await files.read(relsPath), workbookPath);
    const sheets = [];
    let date1904 = false, workbookPropertiesSeen = false, sheetsNode = null;
    xml(await files.read(workbookPath), (node, parent, root) => {
      if (node.uri !== MAIN) return;
      const a = attrs(node);
      if (node.local === 'workbookPr') {
        if (workbookPropertiesSeen || parent !== root) fail('UNSUPPORTED_FORMAT');
        workbookPropertiesSeen = true;
        if (Object.hasOwn(a, 'date1904') && !['0', '1', 'true', 'false'].includes(a.date1904)) fail('UNSUPPORTED_FORMAT');
        date1904 = ['1', 'true'].includes(a.date1904);
      }
      if (node.local === 'sheets') {
        if (sheetsNode || parent !== root) fail('UNSUPPORTED_FORMAT');
        sheetsNode = node;
      }
      if (node.local === 'sheet') {
        if (!sheetsNode || parent !== sheetsNode) fail('UNSUPPORTED_FORMAT');
        if (sheets.length >= LIMITS.sheets) fail('RESOURCE_LIMIT');
        const id = Object.values(node.attributes).find((v) => v.local === 'id' && v.uri === DOC_REL)?.value;
        const rel = rels.get(id);
        const name = a.name ?? '';
        if (!name || name.length > 128 || sheets.some((s) => s.name === name) || rel?.type !== `${DOC_REL}/worksheet`) fail('UNSUPPORTED_FORMAT');
        sheets.push({ name, path: rel.path });
      }
    }, () => {}, () => {}, 'workbook');
    if (!sheets.length) fail('UNSUPPORTED_FORMAT');
    const singletonPart = (type) => {
      const parts = [...rels.values()].filter((r) => r.type === `${DOC_REL}/${type}`);
      if (parts.length > 1) fail('UNSUPPORTED_FORMAT');
      return parts[0];
    };
    const stringPart = singletonPart('sharedStrings');
    const stylesPart = singletonPart('styles');
    const strings = stringPart ? sharedStrings(await files.read(stringPart.path)) : [];
    const styles = stylesPart ? dateStyles(await files.read(stylesPart.path)) : { dates: new Set(), count: 1 };
    const candidates = [], budget = { cells: 0, resolvedCharacters: 0 };
    for (const sheet of sheets) {
      const rows = sheetRows(await files.read(sheet.path), strings, styles, budget);
      for (const row of rows) {
        const columns = new Map();
        let duplicate = false;
        for (const [col, c] of row.cells) {
          const label = c.value.replace(/\s/g, '').replace(/（/g, '(').replace(/）/g, ')');
          const field = Object.hasOwn(HEADERS, label) ? HEADERS[label] : undefined;
          if (!field) continue;
          if (c.formula || columns.has(field)) duplicate = true;
          columns.set(field, col);
        }
        if (REQUIRED.every((f) => columns.has(f))) {
          if (duplicate) fail('UNSUPPORTED_FORMAT');
          candidates.push({ sheet: sheet.name, headerRow: row.number, columns, rows });
        }
      }
    }
    if (candidates.length > 1) fail('AMBIGUOUS_TABLE');
    if (!candidates.length) fail('UNSUPPORTED_FORMAT');
    const table = candidates[0];
    const data = table.rows.filter((r) => r.number > table.headerRow && [...r.cells.values()].some((c) => nonempty(c.value) || c.formula));
    if (data.length > 10000) fail('RESOURCE_LIMIT');
    const rows = data.map((r) => normalizeRow(r, table, styles, date1904, BigInt(maxAmountMinor)));
    const result = { format: 'wechat-detail-v1', table: { sheet: table.sheet, headerRow: table.headerRow },
      sourceColumns: Object.fromEntries(table.columns), rows,
      summary: { total: rows.length, ready: rows.filter((r) => r.kind === 'ready').length,
        needsConfirmation: rows.filter((r) => r.kind === 'needs_confirmation').length, invalid: rows.filter((r) => r.kind === 'invalid').length } };
    // Mirror the worker's message envelope. The reference budget bounds this
    // allocation; the byte budget also covers duplicated fields and object keys.
    if (serialize({ result }).byteLength > WECHAT_RESULT_LIMITS.resultBytes) fail('RESOURCE_LIMIT');
    return result;
  } catch (error) {
    if (['INVALID_FILE', 'UNSUPPORTED_FORMAT', 'AMBIGUOUS_TABLE', 'UNSAFE_WORKBOOK', 'RESOURCE_LIMIT'].includes(error?.code)) throw error;
    fail('INVALID_FILE');
  } finally { files?.close(); }
}
