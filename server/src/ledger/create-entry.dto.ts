import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Matches, ValidateBy } from 'class-validator';
import { parseBusinessDate } from './business-date.js';
import { parseEntryAmount } from './money.js';

export type LedgerDirection = 'income' | 'expense';

function validAmount(value: unknown): boolean {
  try {
    parseEntryAmount(value);
    return true;
  } catch {
    return false;
  }
}

function validBusinessDate(value: unknown): boolean {
  try {
    parseBusinessDate(value);
    return true;
  } catch {
    return false;
  }
}

export function validLedgerNote(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;

  let codePoints = 0;
  for (const character of value) {
    if (character === '\0') return false;
    const firstUnit = character.charCodeAt(0);
    if (character.length === 1 && firstUnit >= 0xd800 && firstUnit <= 0xdfff) return false;
    codePoints += 1;
    if (codePoints > 500) return false;
  }
  return true;
}

export class CreateEntryDto {
  @IsString()
  @ValidateBy({ name: 'entryAmount', validator: { validate: validAmount } })
  amount!: string;

  @IsIn(['income', 'expense'])
  direction!: LedgerDirection;

  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  categoryId?: string | null;

  @IsString()
  @ValidateBy({ name: 'businessDate', validator: { validate: validBusinessDate } })
  occurredOn!: string;

  @Transform(({ value }: { value: unknown }) => value === '' ? null : value)
  @IsOptional()
  @ValidateBy({ name: 'ledgerNote', validator: { validate: validLedgerNote } })
  note?: string | null;
}

export interface NormalizedCreateEntry {
  readonly amountMinor: bigint;
  readonly direction: LedgerDirection;
  readonly categoryId: string | null;
  readonly occurredOn: string;
  readonly note: string | null;
}

export function normalizeCreateEntry(dto: CreateEntryDto): NormalizedCreateEntry {
  return {
    amountMinor: parseEntryAmount(dto.amount),
    direction: dto.direction,
    categoryId: dto.categoryId ?? null,
    occurredOn: parseBusinessDate(dto.occurredOn),
    note: dto.note ?? null,
  };
}

export function ledgerIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: '请求参数校验失败',
      details: [{ path: 'Idempotency-Key', constraints: ['idempotencyKeyFormat'] }],
    });
  }
  return value;
}
