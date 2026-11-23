import { jest } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AccountSuggestionDto } from '../../src/auth/account-suggestion.dto.js';
import {
  AccountSuggestionService,
  composeAccount,
  suffixRange,
} from '../../src/auth/account-suggestions.service.js';
import type { AuthStore } from '../../src/auth/auth-store.js';

const errors = (body: object) =>
  validate(plainToInstance(AccountSuggestionDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('账号自动生成后缀', () => {
  it.each([
    { prefix: 0, min: 4, max: 12 },
    { prefix: 1, min: 4, max: 12 },
    { prefix: 20, min: 4, max: 12 },
    { prefix: 27, min: 4, max: 5 },
    { prefix: 28, min: 4, max: 4 },
    { prefix: 29, min: 3, max: 3 },
    { prefix: 31, min: 1, max: 1 },
  ])('前缀长度 $prefix 对应后缀区间 $min～$max', ({ prefix, min, max }) => {
    expect(suffixRange(prefix)).toEqual({ min, max });
  });

  it('拼接结果满足账号规则且不含易混淆字符', () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const account = composeAccount('student_', 4 + (attempt % 9));
      expect(account).toMatch(/^student_[a-km-np-z2-9]{4,12}$/);
      expect(account).toMatch(/^[a-z][a-z0-9_]{3,31}$/);
      const bare = composeAccount('', 12);
      expect(bare).toHaveLength(12);
      expect(bare).toMatch(/^[a-z][a-km-np-z2-9]{11}$/);
    }
  });

  it('前缀缺失、空串、大小写与首尾空白均由 DTO 规范化', async () => {
    expect(await errors({})).toHaveLength(0);
    expect(await errors({ prefix: '' })).toHaveLength(0);
    const normalized = plainToInstance(AccountSuggestionDto, { prefix: '  Stu_Dent  ' });
    expect(normalized.prefix).toBe('stu_dent');
    expect(await errors({ prefix: 'Stu_Dent' })).toHaveLength(0);
  });

  it.each([
    { prefix: '1abc' },
    { prefix: 'a-b' },
    { prefix: '学生' },
    { prefix: 'a'.repeat(32) },
    { prefix: 123 },
    { extra: 'x' },
  ])('非法请求被拒绝：%j', async (body) => {
    expect((await errors(body)).length).toBeGreaterThan(0);
  });
});

describe('账号生成服务', () => {
  const service = (results: Array<{ id: string } | null>) => {
    const transaction = jest.fn(async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        user: {
          findUnique: async () => results.shift() ?? null,
        },
      }),
    );
    return {
      transaction,
      subject: new AccountSuggestionService({ transaction } as unknown as AuthStore),
    };
  };

  it('跳过已占用账号并返回可用结果', async () => {
    const { subject, transaction } = service([{ id: 'taken' }, { id: 'taken' }]);
    const { account } = await subject.suggest('stu');
    expect(account.startsWith('stu')).toBe(true);
    expect(account).toMatch(/^stu[a-km-np-z2-9]{4,12}$/);
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('连续五次都冲突时明确失败，不返回未确认账号', async () => {
    const { subject, transaction } = service([
      { id: '1' },
      { id: '2' },
      { id: '3' },
      { id: '4' },
      { id: '5' },
    ]);
    await expect(subject.suggest('stu')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(transaction).toHaveBeenCalledTimes(5);
  });

  it('前缀达到账号最大长度时不再拼接随机串', async () => {
    const prefix = 'a' + 'b'.repeat(30);
    const { subject } = service([null]);
    const { account } = await subject.suggest(prefix);
    expect(account).toHaveLength(32);
    expect(account.startsWith(prefix)).toBe(true);
  });
});
