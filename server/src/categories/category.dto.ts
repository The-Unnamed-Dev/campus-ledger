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

export type CategoryUpdate = { name?: string; icon?: CategoryIcon };

export function categoryId(value: string): string {
  if (value.length !== 32 || /[^a-f0-9]/.test(value)) {
    throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '分类标识格式无效' });
  }
  return value;
}

export function parseCategoryUpdate(body: unknown): CategoryUpdate {
  const invalid = () => new BadRequestException({
    code: ErrorCode.VALIDATION_ERROR, message: '分类编辑仅接受有效的名称或图标',
  });
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const fields = Object.keys(body);
  if (fields.length === 0 || fields.some((field) => field !== 'name' && field !== 'icon')) throw invalid();

  const update: CategoryUpdate = {};
  if (Object.hasOwn(body, 'name') && 'name' in body) {
    const name = normalizeName(body.name);
    if (typeof name !== 'string' || !validName(name)) throw invalid();
    update.name = name;
  }
  if (Object.hasOwn(body, 'icon') && 'icon' in body) {
    const icon = CATEGORY_ICONS.find((allowed) => allowed === body.icon);
    if (icon === undefined) throw invalid();
    update.icon = icon;
  }
  return update;
}

export function categoryRequestKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value) || /\s/.test(value)) {
    throw new BadRequestException({ code: ErrorCode.VALIDATION_ERROR, message: '请求标识格式无效' });
  }
  return value;
}
