import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, ValidateBy } from 'class-validator';
import { CategoryIcon, LedgerDirection } from '../generated/prisma/client.js';
import { ErrorCode } from '../common/errors/error-codes.js';

export const CATEGORY_ICONS = Object.values(CategoryIcon);
export const CATEGORY_DIRECTIONS = Object.values(LedgerDirection);

export function normalizeName(value: unknown): unknown {
  return typeof value === 'string' && !/[\p{Cc}\p{Cs}]/u.test(value) ? value.trim().normalize('NFC') : value;
}

export function validName(value: unknown): boolean {
  return typeof value === 'string' && Array.from(value).length >= 1 &&
    Array.from(value).length <= 32 && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export class CreateCategoryDto {
  @Transform(({ value }: { value: unknown }) => normalizeName(value))
  @IsString()
  @ValidateBy({ name: 'categoryName', validator: { validate: validName } })
  name!: string;

  @IsIn(CATEGORY_ICONS)
  icon!: CategoryIcon;

  @IsIn(CATEGORY_DIRECTIONS)
  direction!: LedgerDirection;
}

export class CategoryQueryDto {
  @IsOptional()
  @IsIn(CATEGORY_DIRECTIONS)
  direction?: LedgerDirection;
}

export function categoryRequestKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value) || /\s/.test(value)) {
    throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '请求标识格式无效' });
  }
  return value;
}
