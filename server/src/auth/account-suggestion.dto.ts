import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches } from 'class-validator';

// 空前缀表示不拼接，由服务端生成完整账号。
const PREFIX = /^$|^[a-z][a-z0-9_]{0,30}$/;

export class AccountSuggestionDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => typeof value === 'string'
    ? value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value)
  @IsString()
  @Matches(PREFIX)
  prefix?: string;
}
