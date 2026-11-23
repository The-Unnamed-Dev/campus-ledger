import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { unavailable } from './auth-error.js';
import { AuthStore } from './auth-store.js';

const LETTERS = 'abcdefghijkmnpqrstuvwxyz';
const DIGITS = '23456789';
const ALPHABET = LETTERS + DIGITS;
const MAX_ACCOUNT = 32;
const MIN_SUFFIX = 4;
const MAX_SUFFIX = 12;
const ATTEMPTS = 5;

export function suffixRange(prefixLength: number) {
  const budget = MAX_ACCOUNT - prefixLength;
  const max = Math.min(MAX_SUFFIX, budget);
  const min = Math.min(MIN_SUFFIX, max);
  return { min: Math.max(1, min), max };
}

export function composeAccount(prefix: string, length: number) {
  if (!Number.isInteger(length) || length < 1) {
    throw new Error('账号后缀长度无效');
  }
  let suffix = '';
  for (let index = 0; index < length; index += 1) {
    // 空前缀时账号首字符仍必须是字母。
    const source = prefix === '' && index === 0 ? LETTERS : ALPHABET;
    suffix += source.charAt(randomInt(source.length));
  }
  return prefix + suffix;
}

@Injectable()
export class AccountSuggestionService {
  constructor(private readonly store: AuthStore) {}

  async suggest(prefix: string): Promise<{ account: string }> {
    const { min, max } = suffixRange(prefix.length);
    if (max < min) {
      throw unavailable();
    }
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const account = composeAccount(prefix, min + randomInt(max - min + 1));
      const taken = await this.store.transaction(async (tx) =>
        tx.user.findUnique({ where: { account }, select: { id: true } }),
      );
      if (!taken) {
        return { account };
      }
    }
    throw unavailable();
  }
}
