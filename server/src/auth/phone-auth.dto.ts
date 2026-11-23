import { Transform } from 'class-transformer';
import { IsString, Matches, ValidateBy, type ValidationArguments } from 'class-validator';
import { validPasswordFormat, weakPassword } from './password-policy.js';

const MAINLAND_PHONE = /^\+861[3-9][0-9]{9}$/;
const CHALLENGE_ID = /^[a-f0-9]{32}$/;
const CODE = /^[0-9]{6}$/;

export function normalizeMainlandPhone(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const phone = /^1[3-9][0-9]{9}$/.test(trimmed) ? `+86${trimmed}` : trimmed;
  return MAINLAND_PHONE.test(phone) ? phone : undefined;
}

const phoneValue = ({ value }: { value: unknown }) => normalizeMainlandPhone(value) ?? value;
const passwordFormat = (value: unknown) => validPasswordFormat(value);
const passwordWeak = (value: unknown, args?: ValidationArguments) => {
  if (!validPasswordFormat(value)) return true;
  return !weakPassword(
    value as string,
    (args?.object as { account?: string } | undefined)?.account,
  );
};

export class PhoneResetDto {
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{3,31}$/)
  account!: string;

  @Transform(phoneValue)
  @IsString()
  @Matches(MAINLAND_PHONE)
  phone!: string;
}

export class PhoneRegistrationDto extends PhoneResetDto {
  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: passwordFormat } })
  @ValidateBy({ name: 'passwordWeak', validator: { validate: passwordWeak } })
  password!: string;
}

export class ConfirmPhoneRegistrationDto extends PhoneRegistrationDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  challengeId!: string;

  @IsString()
  @Matches(CODE)
  code!: string;
}

export class ConfirmPhoneResetDto extends PhoneResetDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  challengeId!: string;

  @IsString()
  @Matches(CODE)
  code!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: passwordFormat } })
  @ValidateBy({ name: 'passwordWeak', validator: { validate: passwordWeak } })
  newPassword!: string;
}

export class PhoneChangeDto {
  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: {
    validate: (value: unknown) => typeof value === 'string' &&
      !/[\p{Cc}\p{Cs}]/u.test(value) && Array.from(value).length >= 6 && Array.from(value).length <= 128,
  } })
  oldPassword!: string;
}

export class ConfirmPhoneChangeDto extends PhoneChangeDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  challengeId!: string;

  @IsString()
  @Matches(CODE)
  code!: string;

  @IsString()
  @ValidateBy({ name: 'passwordFormat', validator: { validate: passwordFormat } })
  @ValidateBy({ name: 'passwordWeak', validator: { validate: passwordWeak } })
  newPassword!: string;
}

export class PhoneBindingDto extends PhoneChangeDto {
  @Transform(phoneValue)
  @IsString()
  @Matches(MAINLAND_PHONE)
  phone!: string;
}

export class ConfirmPhoneBindingDto extends PhoneBindingDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  challengeId!: string;

  @IsString()
  @Matches(CODE)
  code!: string;
}

export class PhoneRebindOldDto extends PhoneChangeDto {
  @Transform(phoneValue)
  @IsString()
  @Matches(MAINLAND_PHONE)
  newPhone!: string;
}

export class PhoneRebindNewDto extends PhoneRebindOldDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  oldChallengeId!: string;

  @IsString()
  @Matches(CODE)
  oldCode!: string;
}

export class ConfirmPhoneRebindDto extends PhoneRebindOldDto {
  @IsString()
  @Matches(CHALLENGE_ID)
  oldChallengeId!: string;

  @IsString()
  @Matches(CHALLENGE_ID)
  newChallengeId!: string;

  @IsString()
  @Matches(CODE)
  newCode!: string;
}
