import type { INestApplication } from '@nestjs/common';
import { BUDGET_WRITE_FIELDS, invalidBudget } from '../budgets/budget-input.js';
import { LedgerProblem } from './ledger-problem.js';
import { INSTALLMENT_FIELDS } from './installment.js';

export interface LedgerHttpRequest {
  method?: string;
  url?: string;
  headers: { 'content-type'?: string; 'content-length'?: string; 'transfer-encoding'?: string };
  rawBody?: Buffer;
}

const LEDGER_FIELDS = new Set(['amount', 'direction', 'categoryId', 'occurredOn', 'note', 'merchant', 'scene']);
const EDIT_FIELDS = new Set(['version', 'amount', 'direction', 'categoryId', 'occurredOn', 'merchant', 'note', 'scene']);
const invalid = () => new LedgerProblem('INVALID_REQUEST');
const isCreate = (request: LedgerHttpRequest): boolean =>
  request.method === 'POST' && /^\/ledger\/entries\/?(?:\?|$)/i.test(request.url ?? '');
const isInstallment = (request: LedgerHttpRequest): boolean =>
  request.method === 'POST' && /^\/ledger\/installments\/?(?:\?|$)/i.test(request.url ?? '');
const isEdit = (request: LedgerHttpRequest): boolean =>
  request.method === 'PATCH' && /^\/ledger\/entries\/[^/?]+\/?(?:\?|$)/i.test(request.url ?? '');
const isDelete = (request: LedgerHttpRequest): boolean =>
  request.method === 'DELETE' && /^\/ledger\/entries\/[^/?]+\/?(?:\?|$)/i.test(request.url ?? '');
const isBudget = (request: LedgerHttpRequest): boolean => /^\/budgets\/?(?:\?|$)/i.test(request.url ?? '');
const isBudgetWrite = (request: LedgerHttpRequest): boolean => request.method === 'PUT' && isBudget(request);
const isImportCancel = (request: LedgerHttpRequest): boolean => request.method === 'POST' && /^\/imports\/[^/?]+\/cancel\/?(?:\?|$)/i.test(request.url ?? '');
const isImportConfirm = (request: LedgerHttpRequest): boolean => request.method === 'POST' && /^\/imports\/[^/?]+\/confirm\/?(?:\?|$)/i.test(request.url ?? '');
const isImportApplyDefaults = (request: LedgerHttpRequest): boolean => request.method === 'POST' && /^\/imports\/[^/?]+\/apply-defaults\/?(?:\?|$)/i.test(request.url ?? '');
const isImportRowUpdate = (request: LedgerHttpRequest): boolean => request.method === 'PATCH' && /^\/imports\/[^/?]+\/rows\/[^/?]+\/?(?:\?|$)/i.test(request.url ?? '');
const isImportBulkSkip = (request: LedgerHttpRequest): boolean => request.method === 'POST' && /^\/imports\/[^/?]+\/rows\/bulk-skip\/?(?:\?|$)/i.test(request.url ?? '');
const isImportBulkDecide = (request: LedgerHttpRequest): boolean => request.method === 'POST' && /^\/imports\/[^/?]+\/rows\/bulk-decide\/?(?:\?|$)/i.test(request.url ?? '');
const isGameJsonWrite = (request: LedgerHttpRequest): boolean =>
  (request.method === 'POST' && /^\/game\/(?:merges|exchanges)\/?(?:\?|$)/i.test(request.url ?? '')) ||
  (request.method === 'PUT' && /^\/game\/citizens\/[^/?]+\/job\/?(?:\?|$)/i.test(request.url ?? ''));
const IMPORT_ROW_FIELDS = new Set(['version', 'source', 'corrections', 'duplicateOverride', 'decision', 'saveMerchantAlias']);
const isJson = (request: LedgerHttpRequest): boolean =>
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(request.headers['content-type'] ?? '');

function scanRootKeys(text: string, allowedFields: Set<string>): void {
  const seen = new Set<string>();
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') depth--;
    else if (character === '"') {
      const start = index;
      while (++index < text.length) {
        if (text[index] === '\\') index++;
        else if (text[index] === '"') break;
      }
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      if (depth !== 1 || text[next] !== ':') continue;
      const name = JSON.parse(text.slice(start, index + 1)) as string;
      if (!allowedFields.has(name) || seen.has(name)) throw invalid();
      seen.add(name);
    }
  }
}

/** #66: nested row-update objects (source, corrections) must not hide duplicate members either. */
function rejectNestedDuplicates(text: string): void {
  const objects: (Set<string> | null)[] = [];
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '{') objects.push(new Set());
    else if (character === '[') objects.push(null);
    else if (character === '}' || character === ']') objects.pop();
    else if (character === '"') {
      const start = index;
      while (++index < text.length) {
        if (text[index] === '\\') index++;
        else if (text[index] === '"') break;
      }
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      const members = objects.at(-1);
      if (!members || text[next] !== ':') continue;
      const name = JSON.parse(text.slice(start, index + 1)) as string;
      if (members.has(name)) throw invalid();
      members.add(name);
    }
  }
}

/** #46: retain original members before JSON.parse/class-transformer discard them. */
export function validateRawLedgerBody(rawBody: Buffer | undefined, fields: Set<string> = LEDGER_FIELDS): void {
  if (!rawBody) throw invalid();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  } catch { throw invalid(); }
  scanRootKeys(text, fields);
}

export function validateRawDeleteBody(
  rawBody: Buffer | undefined,
  headers: { 'content-length'?: string; 'transfer-encoding'?: string } = {},
): void {
  // §9.3.6: DELETE must have no body — reject any content-length > 0, chunked encoding, or raw bytes.
  if (headers['transfer-encoding']) throw invalid();
  const length = headers['content-length'];
  if (length !== undefined && length !== '0') throw invalid();
  if (rawBody && rawBody.length > 0) throw invalid();
}

export function validateRawInstallment(request: LedgerHttpRequest & { originalUrl: string }): void {
  if (!isJson(request) || request.originalUrl.includes('?')) throw invalid();
  validateRawLedgerBody(request.rawBody, INSTALLMENT_FIELDS);
}

export function installLedgerIngress(app: INestApplication): void {
  app.use((request: LedgerHttpRequest, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    if (isCreate(request) || isEdit(request) || isDelete(request) || isBudget(request)) response.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Use the adapter with rawBody=false: Nest's rawBody option otherwise replaces
  // verify. Capture ledger bytes in production and every configureApp test app.
  const adapter = app.getHttpAdapter();
  if (!adapter.useBodyParser) throw new Error('记账接口需要支持原始 JSON 校验的 HTTP 适配器');
  adapter.useBodyParser('json', false, {
    verify: (request: LedgerHttpRequest, _response: unknown, buffer: Buffer) => {
      if (isCreate(request) || isInstallment(request) || isEdit(request) || isDelete(request) || isBudgetWrite(request) || isImportCancel(request)
        || isImportRowUpdate(request) || isImportConfirm(request) || isImportApplyDefaults(request)
        || isImportBulkSkip(request) || isImportBulkDecide(request) || isGameJsonWrite(request)) request.rawBody = buffer;
    },
  });
  app.use((error: unknown, request: LedgerHttpRequest, _response: unknown, next: (error?: unknown) => void) => {
    const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
    const isLedger = isCreate(request) || isInstallment(request) || isEdit(request) || isDelete(request);
    if (typeof status === 'number' && status >= 400 && status < 500) {
      if (isBudgetWrite(request)) { next(invalidBudget()); return; }
      if (isLedger) { next(invalid()); return; }
    }
    next(error);
  });
  app.use((request: LedgerHttpRequest, _response: unknown, next: (error?: unknown) => void) => {
    try {
      if (isDelete(request)) {
        validateRawDeleteBody(request.rawBody, request.headers);
        next();
      } else if (isCreate(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, LEDGER_FIELDS);
        next();
      } else if (isEdit(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, EDIT_FIELDS);
        next();
      } else if (isImportCancel(request) || isImportConfirm(request) || isImportApplyDefaults(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, new Set(['version']));
        next();
      } else if (isImportBulkDecide(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, new Set(['version', 'decision', 'scope', 'ordinals', 'except']));
        rejectNestedDuplicates(new TextDecoder('utf-8', { fatal: true }).decode(request.rawBody));
        next();
      } else if (isImportBulkSkip(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, new Set(['version', 'ordinals', 'except']));
        rejectNestedDuplicates(new TextDecoder('utf-8', { fatal: true }).decode(request.rawBody));
        next();
      } else if (isImportRowUpdate(request)) {
        if (!isJson(request)) throw invalid();
        validateRawLedgerBody(request.rawBody, IMPORT_ROW_FIELDS);
        rejectNestedDuplicates(new TextDecoder('utf-8', { fatal: true }).decode(request.rawBody));
        next();
      } else if (isBudgetWrite(request)) {
        if (!isJson(request)) throw invalidBudget();
        validateRawLedgerBody(request.rawBody, BUDGET_WRITE_FIELDS);
        next();
      } else {
        next();
      }
    } catch { next(isBudgetWrite(request) ? invalidBudget() : invalid()); }
  });
}
