import { Transform } from 'class-transformer';
import { IsIn, IsString, Matches, ValidateBy, type ValidationArguments } from 'class-validator';
import { normalizeContact, type ContactKind } from './registration.dto.js';
import { validPasswordFormat, weakPassword } from './password-policy.js';

export class ResetRequestDto {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account!: string;

  @IsIn(['phone', 'email'])
  contactType!: ContactKind;

  @IsString()
  @ValidateBy({ name: 'contactFormat', validator: {
    validate: (value: unknown, args?: ValidationArguments) =>
      normalizeContact((args?.object as ResetRequestDto | undefined)?.contactType, value) !== undefined,
  } })
  contact!: string;
}

export class ResetPasswordDto {
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  challengeId!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  secret!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: {
    validate: (value: unknown) => validPasswordFormat(value),
  } })
  @ValidateBy({ name: 'passwordWeak', validator: {
    validate: (value: unknown) => !validPasswordFormat(value) || !weakPassword(value as string),
  } })
  password!: string;
}
