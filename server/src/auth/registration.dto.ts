import { Transform } from 'class-transformer';
import { IsIn, IsString, Matches, ValidateBy, isEmail, type ValidationArguments } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { validPasswordFormat, weakPassword } from './password-policy.js';

export type ContactKind = 'phone' | 'email';
export interface RegistrationInput { account: string; password: string; contactType: ContactKind; contact: string }

const passwordFormat = (value: unknown) => validPasswordFormat(value);
const passwordWeak = (value: unknown, args?: ValidationArguments) => {
  if (!validPasswordFormat(value)) return true;
  return !weakPassword(
    value as string,
    (args?.object as { account?: string } | undefined)?.account,
  );
};

export function normalizeContact(kind: unknown, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const contact = value.trim();
  if (kind === 'phone') {
    const phone = /^1[0-9]{10}$/.test(contact) ? `+86${contact}` : contact;
    return /^\+[1-9][0-9]{7,14}$/.test(phone) ? phone : undefined;
  }
  if (kind !== 'email' || !/^[\x21-\x7e]+$/.test(contact) || contact.length > 254 ||
    (contact.split('@')[0]?.length ?? 0) > 64 || !isEmail(contact, { allow_utf8_local_part: false })) return undefined;
  return contact.toLowerCase();
}

export class RegistrationDto implements RegistrationInput {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: passwordFormat } })
  @ValidateBy({ name: 'passwordWeak', validator: { validate: passwordWeak } })
  password!: string;

  @IsIn(['phone', 'email'])
  contactType!: ContactKind;

  @IsString()
  @ValidateBy({ name: 'contactFormat', validator: {
    validate: (value: unknown, args?: ValidationArguments) =>
      normalizeContact((args?.object as RegistrationDto | undefined)?.contactType, value) !== undefined,
  } })
  contact!: string;
}

export class ConfirmRegistrationDto extends RegistrationDto {
  @IsString()
  @Matches(/^[a-f0-9]{32}$/)
  challengeId!: string;

  @IsString()
  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export interface DirectRegistrationInput { account: string; password: string }

export class DirectRegistrationDto implements DirectRegistrationInput {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: passwordFormat } })
  @ValidateBy({ name: 'passwordWeak', validator: { validate: passwordWeak } })
  password!: string;
}

export function requestKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(value)) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: '请求参数校验失败',
      details: [{ path: 'Idempotency-Key', constraints: ['requestKeyFormat'] }] });
  }
  return value;
}
