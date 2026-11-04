import { createHash } from 'node:crypto';
import type { CreateEntryMode, NormalizedCreateEntry } from './create-entry.dto.js';

export const CREATE_ENTRY_OPERATION = 'create_ledger_entry' as const;
export const CREATE_ENTRY_FINGERPRINT_VERSION = 'ledger-entry:v1' as const;
export const QUICK_CREATE_ENTRY_FINGERPRINT_VERSION = 'ledger-entry:quick:v1' as const;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function framed(value: string): string {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

/**
 * 外部幂等键只以摘要持久化，不将明文带入数据库或日志。
 * 用户与操作域由数据库唯一约束组合，不在此摘要中混入。
 */
export function digestIdempotencyKey(key: string): string {
  return sha256(key);
}

/**
 * 指纹使用已规范化的领域值，不依赖 JSON 属性顺序或金额原始写法。
 * 长度前缀避免分隔符出现在用户备注时产生拼接歧义。
 */
export function fingerprintCreateEntry(entry: NormalizedCreateEntry, mode: CreateEntryMode = 'manual'): string {
  const semantic = [
    mode === 'quick' ? QUICK_CREATE_ENTRY_FINGERPRINT_VERSION : CREATE_ENTRY_FINGERPRINT_VERSION,
    CREATE_ENTRY_OPERATION,
    entry.amountMinor.toString(),
    entry.direction,
    entry.categoryId === null ? 'category:none' : 'category:value',
    entry.categoryId ?? '',
    mode === 'quick' ? 'date:auto' : entry.occurredOn,
    entry.note === null ? 'note:none' : 'note:value',
    entry.note ?? '',
  ];
  return sha256(semantic.map(framed).join(''));
}
