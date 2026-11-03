import { Transform } from 'class-transformer';
import { IsInt, Min, Max, ValidateBy, ValidateIf } from 'class-validator';

const text = (max: number) => ValidateBy({ name: `profileText${max}`, validator: {
  validate: (value: unknown) => value === null || (typeof value === 'string' &&
    Array.from(value).length <= max && !/[\p{Cc}\p{Cs}]/u.test(value)),
} });

export class ProfilePatchDto {
  @IsInt() @Min(0) @Max(2147483646)
  version!: number;

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' && !/[\p{Cc}\p{Cs}]/u.test(value) ? value.trim() : value)
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined) @text(100)
  school?: string | null;

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' && !/[\p{Cc}\p{Cs}]/u.test(value) ? value.trim() : value)
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined) @text(32)
  grade?: string | null;
}
