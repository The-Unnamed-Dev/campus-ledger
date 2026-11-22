import { createHash } from 'node:crypto';
import type { CreateEntryMode, LedgerScene, NormalizedCreateEntry } from './create-entry.dto.js';
import { INSTALLMENT_OPERATION, type InstallmentPlan } from './installment.js';

export const CREATE_ENTRY_OPERATION = 'create_ledger_entry' as const;
export const EDIT_ENTRY_OPERATION = 'edit_ledger_entry' as const;
export const DELETE_ENTRY_OPERATION = 'delete_ledger_entry' as const;
export const CREATE_ENTRY_FINGERPRINT_VERSION = 'ledger-entry:v1' as const;
export const QUICK_CREATE_ENTRY_FINGERPRINT_VERSION = 'ledger-entry:quick:v1' as const;
export const CREATE_ENTRY_V2_FINGERPRINT_VERSION = 'ledger-entry:v2' as const;
export const QUICK_CREATE_ENTRY_V2_FINGERPRINT_VERSION = 'ledger-entry:quick:v2' as const;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function framed(value: string): string {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

// #51：scene 只在非 null 时追加到指纹末尾，历史回执（无场景）保持可重放。
function sceneFrames(scene: LedgerScene | null | undefined): string[] {
  if (scene === null || scene === undefined) return [];
  return ['scene:value', scene];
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
    ...sceneFrames(entry.scene),
  ];
  return sha256(semantic.map(framed).join(''));
}

export function fingerprintCreateEntryV2(entry: NormalizedCreateEntry & { merchant: string | null }, mode: CreateEntryMode = 'manual'): string {
  const semantic = [
    mode === 'quick' ? QUICK_CREATE_ENTRY_V2_FINGERPRINT_VERSION : CREATE_ENTRY_V2_FINGERPRINT_VERSION,
    CREATE_ENTRY_OPERATION,
    entry.amountMinor.toString(),
    entry.direction,
    entry.categoryId === null ? 'category:none' : 'category:value',
    entry.categoryId ?? '',
    mode === 'quick' ? 'date:auto' : entry.occurredOn,
    entry.merchant === null ? 'merchant:none' : 'merchant:value',
    entry.merchant ?? '',
    entry.note === null ? 'note:none' : 'note:value',
    entry.note ?? '',
    ...sceneFrames(entry.scene),
  ];
  return sha256(semantic.map(framed).join(''));
}

export interface EditEntryFingerprintInput {
  entryId: string;
  clientVersion: number;
  amount: bigint | undefined;
  direction: 'income' | 'expense' | undefined;
  categoryId: string | null | undefined;
  occurredOn: string | undefined;
  merchant: string | null | undefined;
  note: string | null | undefined;
  scene: LedgerScene | null | undefined;
}

export function fingerprintEditEntry(input: EditEntryFingerprintInput): string {
  const semantic = [
    'ledger-edit:v1',
    EDIT_ENTRY_OPERATION,
    input.entryId,
    input.clientVersion.toString(),
    input.amount !== undefined ? input.amount.toString() : 'amount:omitted',
    input.direction !== undefined ? input.direction : 'direction:omitted',
    input.categoryId === undefined ? 'category:omitted'
      : input.categoryId === null ? 'category:none' : 'category:value',
    input.categoryId !== undefined && input.categoryId !== null ? input.categoryId : '',
    input.occurredOn !== undefined ? input.occurredOn : 'date:omitted',
    input.merchant === undefined ? 'merchant:omitted'
      : input.merchant === null ? 'merchant:none' : 'merchant:value',
    input.merchant !== undefined && input.merchant !== null ? input.merchant : '',
    input.note === undefined ? 'note:omitted'
      : input.note === null ? 'note:none' : 'note:value',
    input.note !== undefined && input.note !== null ? input.note : '',
    ...(input.scene === undefined ? [] : ['scene:submitted', ...sceneFrames(input.scene)]),
  ];
  return sha256(semantic.map(framed).join(''));
}

export function fingerprintDeleteEntry(entryId: string, clientVersion: number): string {
  const semantic = [
    'ledger-delete:v1',
    DELETE_ENTRY_OPERATION,
    entryId,
    clientVersion.toString(),
  ];
  return sha256(semantic.map(framed).join(''));
}

export function fingerprintInstallment({ algorithmVersion, original, periods }: InstallmentPlan): string {
  const semantic = [
    `ledger-installment:v${algorithmVersion}`,
    INSTALLMENT_OPERATION,
    original.amountMinor.toString(),
    String(periods.length),
    original.occurredOn,
    original.categoryId ?? '',
    original.note === null ? 'note:none' : 'note:value',
    original.note ?? '',
  ];
  return sha256(semantic.map(framed).join(''));
}
