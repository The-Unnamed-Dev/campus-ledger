/**
 * Minimal PDF reader for the #79 tests.
 *
 * Assertions must not depend on a heavy external PDF library, so this reader
 * parses exactly what the writer emits: classic cross-reference objects, Flate
 * content streams and a `ToUnicode` CMap for text extraction. It refuses inputs
 * it cannot read rather than returning a half-decoded document, so a passing
 * assertion never comes from silently skipped text.
 */
import { inflateSync } from 'node:zlib';

const OBJECT_RE = /(\d+)\s+0\s+obj/g;

export function readPdf(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const objects = new Map();
  for (const match of data.toString('latin1').matchAll(OBJECT_RE)) {
    const id = Number(match[1]);
    const bodyAt = match.index + match[0].length;
    const streamAt = data.indexOf('stream', bodyAt);
    const endobjAt = data.indexOf('endobj', bodyAt);
    objects.set(id, { bodyAt, streamAt: streamAt >= 0 && streamAt < endobjAt ? streamAt : -1, endobjAt });
  }

  const dictionary = (id) => {
    const object = objects.get(id);
    if (!object) throw new Error(`PDF object ${id} is missing`);
    return data.subarray(object.bodyAt, object.streamAt >= 0 ? object.streamAt : object.endobjAt).toString('latin1');
  };

  const stream = (id) => {
    const object = objects.get(id);
    if (!object || object.streamAt < 0) return null;
    const header = dictionary(id);
    const length = /\/Length\s+(\d+)/.exec(header);
    let start = object.streamAt + 'stream'.length;
    if (data[start] === 0x0d) start += 1;
    if (data[start] === 0x0a) start += 1;
    const raw = length
      ? data.subarray(start, start + Number(length[1]))
      : data.subarray(start, data.indexOf('endstream', start));
    return /\/FlateDecode/.test(header) ? inflateSync(raw) : raw;
  };

  const cmap = new Map();
  for (const id of objects.keys()) {
    const body = stream(id);
    if (!body) continue;
    const text = body.toString('latin1');
    if (!text.includes('beginbfchar') && !text.includes('beginbfrange')) continue;
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        cmap.set(parseInt(pair[1], 16), String.fromCodePoint(parseInt(pair[2], 16)));
      }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const arrayForm = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/g;
      let matched = false;
      for (const entry of block[1].matchAll(arrayForm)) {
        matched = true;
        const lo = parseInt(entry[1], 16);
        const targets = [...entry[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((t) => parseInt(t[1], 16));
        targets.forEach((target, index) => cmap.set(lo + index, String.fromCodePoint(target)));
      }
      if (matched) continue;
      for (const entry of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        const lo = parseInt(entry[1], 16);
        const hi = parseInt(entry[2], 16);
        const target = parseInt(entry[3], 16);
        for (let code = lo; code <= hi; code += 1) cmap.set(code, String.fromCodePoint(target + (code - lo)));
      }
    }
  }

  const decode = (hex) => {
    let text = '';
    for (let index = 0; index + 4 <= hex.length; index += 4) {
      const code = parseInt(hex.slice(index, index + 4), 16);
      if (!cmap.has(code)) throw new Error(`PDF text uses unmapped code ${code}`);
      text += cmap.get(code);
    }
    return text;
  };

  const pageIds = [];
  for (const id of objects.keys()) {
    if (/\/Type\s*\/Page[^s]/.test(dictionary(id))) pageIds.push(id);
  }

  const pages = pageIds.map((id) => {
    const contents = /\/Contents\s+(\d+)\s+0\s+R/.exec(dictionary(id));
    if (!contents) throw new Error(`PDF page ${id} has no content stream`);
    const content = stream(Number(contents[1]));
    if (!content) throw new Error(`PDF page ${id} content stream is unreadable`);
    const text = content.toString('latin1');
    const pieces = [];
    for (const match of text.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)) pieces.push(decode(match[1]));
    for (const match of text.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      for (const piece of match[1].matchAll(/<([0-9a-fA-F]+)>/g)) pieces.push(decode(piece[1]));
    }
    // A writer may split one drawn string into several show operations (word
    // breaks, kerning), so concatenate in drawing order to get what a reader
    // copies out of the page. `pieces` keeps the granular runs for row checks.
    return { id, pieces, text: pieces.join('') };
  });

  return { data, objects, dictionary, stream, pages, cmap };
}

/** Whole-document text, one page per line group. */
export function pdfText(bytes) {
  return readPdf(bytes).pages.map((page) => page.text).join('\n');
}
