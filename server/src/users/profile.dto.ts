import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, Min, Max, ValidateBy, ValidateIf } from 'class-validator';

const invalidCharacters = /[\p{Cc}\p{Cs}]/u;
const trimText = ({ value }: { value: unknown }) =>
  typeof value === 'string' && !invalidCharacters.test(value) ? value.trim() : value;
const text = (max: number, nullable = true) => ValidateBy({ name: `profileText${max}`, validator: {
  validate: (value: unknown) => (nullable && value === null) || (typeof value === 'string' &&
    Array.from(value).length <= max && !invalidCharacters.test(value)),
} });

export class ProfilePatchDto {
  @IsInt() @Min(0) @Max(2147483646)
  version!: number;

  @Transform(trimText)
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined) @IsNotEmpty() @text(20, false)
  nickname?: string;

  @Transform(trimText)
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined) @text(100)
  school?: string | null;

  @Transform(trimText)
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined) @text(32)
  grade?: string | null;
}
