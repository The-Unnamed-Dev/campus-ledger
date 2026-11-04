import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import type { AuthConfig } from '../auth/auth-config.js';
import { parseBusinessDate } from './business-date.js';
import { LedgerProblem } from './ledger-problem.js';
import type { LedgerQuery } from './query-entry.dto.js';
import { ledgerEntryId } from './query-entry.dto.js';

export interface LedgerPosition { readonly occurredOn: string; readonly id: string }

function context(ownerId: string, query: LedgerQuery): string {
  return createHash('sha256').update(JSON.stringify({
    ownerId, from: query.from, to: query.to, direction: query.direction, categoryId: query.categoryId,
    order: 'occurredOn:desc,id:desc',
  })).digest('hex');
}

function signature(root: Buffer, body: string): string {
  const key = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'campus-ledger/ledger/query-cursor/v1', 32));
  return createHmac('sha256', key).update(body).digest('hex');
}

export function encodeLedgerCursor(config: AuthConfig, ownerId: string, query: LedgerQuery, position: LedgerPosition): string {
  const key = config.keys.get(config.activeKeyId);
  if (!key) throw new ServiceUnavailableException('账单查询暂时不可用，请稍后重试');
  const body = Buffer.from(JSON.stringify([1, config.activeKeyId, context(ownerId, query), position.occurredOn, position.id])).toString('base64url');
  return `${body}.${signature(key, body)}`;
}

export function decodeLedgerCursor(config: AuthConfig, ownerId: string, query: LedgerQuery): LedgerPosition | undefined {
  if (query.cursor === undefined) return undefined;
  try {
    if (query.cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(query.cursor)) throw new Error();
    const [body, mac] = query.cursor.split('.');
    if (!body || !mac) throw new Error();
    const bytes = Buffer.from(body, 'base64url');
    if (bytes.toString('base64url') !== body) throw new Error();
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(value) || value.length !== 5 || value[0] !== 1 ||
      typeof value[1] !== 'string' || typeof value[2] !== 'string' ||
      typeof value[3] !== 'string' || typeof value[4] !== 'string') throw new Error();
    const key = config.keys.get(value[1]);
    if (!key || !timingSafeEqual(Buffer.from(signature(key, body), 'hex'), Buffer.from(mac, 'hex')) ||
      value[2] !== context(ownerId, query)) throw new Error();
    const occurredOn = parseBusinessDate(value[3]), id = ledgerEntryId(value[4]);
    if ((query.from !== undefined && occurredOn < query.from) || (query.to !== undefined && occurredOn >= query.to)) throw new Error();
    return { occurredOn, id };
  } catch { throw new LedgerProblem('INVALID_REQUEST'); }
}
