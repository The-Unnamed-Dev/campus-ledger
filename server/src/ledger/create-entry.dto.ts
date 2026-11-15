import { plainToInstance, Transform } from 'class-transformer';
import { BadRequestException } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, ValidateBy, ValidateIf, validateSync } from 'class-validator';
import { toFieldViolations } from '../common/http/validation.js';
import { LedgerProblem } from './ledger-problem.js';
import { businessDateAt, parseBusinessDate } from './business-date.js';
import { parseEntryAmount } from './money.js';

export type LedgerDirection = 'income' | 'expense';

// PRD §5：餐饮场景只对支出账目有效；来源只由服务端写入，不接受客户端传值。
export const LEDGER_SCENES = ['dine_in', 'takeout', 'other'] as const;
export type LedgerScene = (typeof LEDGER_SCENES)[number];
export const LEDGER_SOURCES = ['manual', 'wechat'] as const;
export type LedgerSource = (typeof LEDGER_SOURCES)[number];

function validAmount(value: unknown): boolean {
  try { parseEntryAmount(value); return true; } catch { return false; }
}

function validBusinessDate(value: unknown): boolean {
  try { parseBusinessDate(value); return true; } catch { return false; }
}

export function validLedgerNote(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  let codePoints = 0;
  for (const character of value) {
    if (character === '\0') return false;
    const firstUnit = character.charCodeAt(0);
    if (character.length === 1 && firstUnit >= 0xd800 && firstUnit <= 0xdfff) return false;
    if (++codePoints > 500) return false;
  }
  return true;
}

export function normalizeMerchantValue(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.normalize('NFC');
}

export function validLedgerMerchant(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return false;
  }
  const normalized = normalizeMerchantValue(value);
  if (normalized === null) return true;
  let codePoints = 0;
  for (const character of normalized) {
    if (character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdfff) return false;
    if (++codePoints > 100) return false;
  }
  return true;
}

export class CreateEntryDto {
  @IsString()
  @ValidateBy({ name: 'entryAmount', validator: { validate: validAmount } })
  amount!: string;

  @ValidateBy({ name: 'ledgerDirection', validator: { validate: (value: unknown) => value === 'income' || value === 'expense' } })
  direction!: LedgerDirection;

  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  categoryId?: string | null;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @ValidateBy({ name: 'businessDate', validator: { validate: validBusinessDate } })
  occurredOn?: string;

  @Transform(({ value }: { value: unknown }) => value === '' ? null : value)
  @IsOptional()
  @ValidateBy({ name: 'ledgerNote', validator: { validate: validLedgerNote } })
  note?: string | null;

  @Transform(({ value }: { value: unknown }) => value === '' ? null : value)
  @IsOptional()
  @ValidateBy({ name: 'ledgerMerchant', validator: { validate: validLedgerMerchant } })
  merchant?: string | null;

  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsIn(LEDGER_SCENES)
  scene?: LedgerScene | null;
}

export interface NormalizedCreateEntry {
  readonly amountMinor: bigint;
  readonly direction: LedgerDirection;
  readonly categoryId: string | null;
  readonly occurredOn: string;
  readonly merchant: string | null;
  readonly note: string | null;
  readonly scene: LedgerScene | null;
}

export type CreateEntryMode = 'manual' | 'quick';

export interface NormalizedCreateRequest {
  readonly mode: CreateEntryMode;
  readonly entry: NormalizedCreateEntry;
}

export function parseCreateEntry(value: unknown): CreateEntryDto {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LedgerProblem('INVALID_REQUEST');
  if (Object.keys(value).some((name) => !['amount', 'direction', 'categoryId', 'occurredOn', 'note', 'merchant', 'scene'].includes(name))) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  // #46：先浅拷贝并校验字段，避免转换器递归遍历非法的嵌套对象或数组。
  const dto = Object.assign(new CreateEntryDto(), value);
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true, forbidUnknownValues: true,
    validationError: { target: false, value: false } });
  if (errors.length > 0) {
    const violations = toFieldViolations(errors);
    const constraints = new Set(violations.flatMap((violation) => violation.constraints));
    const code = constraints.has('entryAmount') ? 'INVALID_AMOUNT'
      : constraints.has('businessDate') ? 'INVALID_BUSINESS_DATE'
        : constraints.has('ledgerDirection') ? 'INVALID_DIRECTION' : 'INVALID_REQUEST';
    const problem = new LedgerProblem(code);
    throw new BadRequestException({ ...problem.getResponse() as object, details: violations });
  }
  if (dto.direction === 'income' && dto.scene !== undefined && dto.scene !== null) {
    throw new LedgerProblem('INVALID_SCENE');
  }
  return plainToInstance(CreateEntryDto, dto);
}

export function normalizeCreateEntry(dto: CreateEntryDto): NormalizedCreateEntry {
  return {
    amountMinor: parseEntryAmount(dto.amount),
    direction: dto.direction,
    categoryId: dto.categoryId ?? null,
    occurredOn: parseBusinessDate(dto.occurredOn),
    merchant: normalizeMerchantValue(dto.merchant),
    note: dto.note ?? null,
    scene: dto.scene ?? null,
  };
}

export function normalizeCreateRequest(dto: CreateEntryDto, now: Date): NormalizedCreateRequest {
  const mode: CreateEntryMode = dto.occurredOn === undefined ? 'quick' : 'manual';
  return {
    mode,
    entry: {
      amountMinor: parseEntryAmount(dto.amount),
      direction: dto.direction,
      categoryId: dto.categoryId ?? null,
      occurredOn: mode === 'quick' ? businessDateAt(now) : parseBusinessDate(dto.occurredOn),
      merchant: normalizeMerchantValue(dto.merchant),
      note: dto.note ?? null,
      scene: dto.scene ?? null,
    },
  };
}

export function ledgerIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
    throw new LedgerProblem('INVALID_IDEMPOTENCY_KEY');
  }
  return value;
}
