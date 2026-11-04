import type { INestApplication } from '@nestjs/common';
import { LedgerProblem } from './ledger-problem.js';

interface LedgerHttpRequest {
  method?: string;
  url?: string;
  headers: { 'content-type'?: string };
  rawBody?: Buffer;
}

const LEDGER_FIELDS = new Set(['amount', 'direction', 'categoryId', 'occurredOn', 'note']);
const invalid = () => new LedgerProblem('INVALID_REQUEST');
const isCreate = (request: LedgerHttpRequest): boolean =>
  request.method === 'POST' && /^\/ledger\/entries\/?(?:\?|$)/i.test(request.url ?? '');

/** #46: retain original members before JSON.parse/class-transformer discard them. */
export function validateRawLedgerBody(rawBody: Buffer | undefined): void {
  if (!rawBody) throw invalid();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  } catch { throw invalid(); }

  // Syntax is already validated. Scan string tokens and decode only root keys.
  // Quoted text in notes and nested values is never interpreted as a member.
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
      if (!LEDGER_FIELDS.has(name) || seen.has(name)) throw invalid();
      seen.add(name);
    }
  }
}

export function installLedgerIngress(app: INestApplication): void {
  app.use((request: LedgerHttpRequest, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    if (isCreate(request)) response.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Use the adapter with rawBody=false: Nest's rawBody option otherwise replaces
  // verify. Capture ledger bytes in production and every configureApp test app.
  const adapter = app.getHttpAdapter();
  if (!adapter.useBodyParser) throw new Error('记账接口需要支持原始 JSON 校验的 HTTP 适配器');
  adapter.useBodyParser('json', false, {
    verify: (request: LedgerHttpRequest, _response: unknown, buffer: Buffer) => {
      if (isCreate(request)) request.rawBody = buffer;
    },
  });
  app.use((error: unknown, request: LedgerHttpRequest, _response: unknown, next: (error?: unknown) => void) => {
    const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
    next(isCreate(request) && typeof status === 'number' && status >= 400 && status < 500 ? invalid() : error);
  });
  app.use((request: LedgerHttpRequest, _response: unknown, next: (error?: unknown) => void) => {
    if (!isCreate(request)) { next(); return; }
    try {
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(request.headers['content-type'] ?? '')) throw invalid();
      validateRawLedgerBody(request.rawBody);
      next();
    } catch { next(invalid()); }
  });
}
