import { LedgerValueError } from './ledger-value.error.js';

export const MAX_ENTRY_AMOUNT_MINOR = 999_999_999_999n;

const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,2}))?$/;

export function parseEntryAmount(value: unknown): bigint {
  if (typeof value !== 'string') throw new LedgerValueError('INVALID_AMOUNT');
  const match = AMOUNT_PATTERN.exec(value);
  if (!match) throw new LedgerValueError('INVALID_AMOUNT');

  const major = match[1];
  if (major === undefined) throw new LedgerValueError('INVALID_AMOUNT');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  const minor = BigInt(major) * 100n + BigInt(fraction || '0');
  if (minor < 1n || minor > MAX_ENTRY_AMOUNT_MINOR) throw new LedgerValueError('INVALID_AMOUNT');
  return minor;
}

export function formatMinorAmount(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const major = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${major}.${fraction}`;
}
