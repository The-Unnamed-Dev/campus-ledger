import { BadRequestException } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, ValidateBy, ValidateIf, validateSync } from 'class-validator';
import { plainToInstance, Transform } from 'class-transformer';
import { toFieldViolations } from '../common/http/validation.js';
import { LedgerProblem } from './ledger-problem.js';
import { parseBusinessDate } from './business-date.js';
import { parseEntryAmount } from './money.js';
import { normalizeMerchantValue, validLedgerMerchant, validLedgerNote, LEDGER_SCENES,
  type LedgerDirection, type LedgerScene } from './create-entry.dto.js';

const EDIT_FIELDS = new Set(['version', 'amount', 'direction', 'categoryId', 'occurredOn', 'merchant', 'note', 'scene']);

function validAmount(value: unknown): boolean {
  try { parseEntryAmount(value); return true; } catch { return false; }
}

function validBusinessDate(value: unknown): boolean {
  try { parseBusinessDate(value); return true; } catch { return false; }
}

export class EditEntryDto {
  version!: number;

  @IsOptional()
  @IsString()
  @ValidateBy({ name: 'entryAmount', validator: { validate: validAmount } })
  amount?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @ValidateBy({ name: 'ledgerDirection', validator: { validate: (value: unknown) => value === 'income' || value === 'expense' } })
  direction?: LedgerDirection;

  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  categoryId?: string | null;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @ValidateBy({ name: 'businessDate', validator: { validate: validBusinessDate } })
  occurredOn?: string;

  @Transform(({ value }: { value: unknown }) => value === '' ? null : value)
  @ValidateIf((_object, value) => value !== undefined)
  @ValidateBy({ name: 'ledgerMerchant', validator: { validate: validLedgerMerchant } })
  merchant?: string | null;

  @Transform(({ value }: { value: unknown }) => value === '' ? null : value)
  @ValidateIf((_object, value) => value !== undefined)
  @ValidateBy({ name: 'ledgerNote', validator: { validate: validLedgerNote } })
  note?: string | null;

  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsIn(LEDGER_SCENES)
  scene?: LedgerScene | null;
}

export interface NormalizedEditEntry {
  readonly entryId: string;
  readonly clientVersion: number;
  readonly amount: bigint | undefined;
  readonly direction: LedgerDirection | undefined;
  readonly categoryId: string | null | undefined;
  readonly occurredOn: string | undefined;
  readonly merchant: string | null | undefined;
  readonly note: string | null | undefined;
  readonly scene: LedgerScene | null | undefined;
}

export function parseEditEntry(value: unknown): EditEntryDto {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LedgerProblem('INVALID_REQUEST');
  const keys = Object.keys(value);
  // version is required; at least one content field required
  if (!keys.includes('version')) throw new LedgerProblem('INVALID_REQUEST');
  const contentKeys = keys.filter((k) => k !== 'version');
  if (contentKeys.length === 0) throw new LedgerProblem('INVALID_REQUEST');
  if (keys.some((name) => !EDIT_FIELDS.has(name))) throw new LedgerProblem('INVALID_REQUEST');

  const raw = value as Record<string, unknown>;
  if (typeof raw['version'] !== 'number' || !Number.isInteger(raw['version']) || raw['version'] < 1) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  // null not accepted for amount/direction/occurredOn
  if (raw['amount'] === null || raw['direction'] === null || raw['occurredOn'] === null) {
    throw new LedgerProblem('INVALID_REQUEST');
  }
  if (raw['direction'] === 'income' && raw['scene'] !== undefined && raw['scene'] !== null) {
    throw new LedgerProblem('INVALID_SCENE');
  }

  const dto = Object.assign(new EditEntryDto(), value);
  const errors = validateSync(dto, { whitelist: false, forbidNonWhitelisted: false,
    validationError: { target: false, value: false } });
  if (errors.length > 0) {
    const violations = toFieldViolations(errors);
    const constraints = new Set(violations.flatMap((v) => v.constraints));
    const code = constraints.has('entryAmount') ? 'INVALID_AMOUNT'
      : constraints.has('businessDate') ? 'INVALID_BUSINESS_DATE'
        : constraints.has('ledgerDirection') ? 'INVALID_DIRECTION' : 'INVALID_REQUEST';
    throw new BadRequestException({ ...new LedgerProblem(code).getResponse() as object, details: violations });
  }
  return plainToInstance(EditEntryDto, dto);
}

export function normalizeEditEntry(dto: EditEntryDto, entryId: string): NormalizedEditEntry {
  return {
    entryId,
    clientVersion: dto.version,
    amount: dto.amount !== undefined ? parseEntryAmount(dto.amount) : undefined,
    direction: dto.direction,
    categoryId: dto.categoryId,
    occurredOn: dto.occurredOn !== undefined ? parseBusinessDate(dto.occurredOn) : undefined,
    merchant: dto.merchant !== undefined ? normalizeMerchantValue(dto.merchant) : undefined,
    note: dto.note !== undefined ? (dto.note ?? null) : undefined,
    scene: dto.scene === undefined ? undefined : (dto.scene ?? null),
  };
}
