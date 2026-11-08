import {
  accountError,
  accountValue,
  contactError,
  FormOperation,
  passwordError,
} from '../src/auth/operations';
import { parseResetLink } from '../src/auth/resetLink';
import { parseVault } from '../src/auth/storage';

test('密码操作标记仅保存非秘密身份，恢复时校验结构', () => {
  const value = {
    active: {
      token: 'a'.repeat(43),
      expiresAt: '2099-01-01',
      passwordWrite: { kind: 'reset', key: 'k'.repeat(32) },
    },
    changes: [],
    revocations: [],
  };
  expect(parseVault(JSON.stringify(value))).toEqual(value);
  expect(() =>
    parseVault(
      JSON.stringify({
        ...value,
        active: {
          ...value.active,
          passwordWrite: { kind: 'reset', key: 1234 },
        },
      }),
    ),
  ).toThrow();
});
import { ApiClient } from '../src/api/client';

test('同一表单重试保持身份，修改字段新建身份', () => {
  let count = 0;
  const operation = new FormOperation(() => String(++count));
  expect(operation.for({ amount: '10' })).toBe('1');
  expect(operation.for({ amount: '10' })).toBe('1');
  expect(operation.for({ amount: '11' })).toBe('2');
  operation.clear();
  expect(operation.for({ amount: '11' })).toBe('3');
});
test('随机数生成失败不把新内容绑定到旧请求身份', () => {
  const generate = jest
    .fn()
    .mockReturnValueOnce('old')
    .mockImplementationOnce(() => {
      throw new Error('random unavailable');
    })
    .mockReturnValue('new');
  const operation = new FormOperation(generate);
  expect(operation.for({ value: 1 })).toBe('old');
  expect(() => operation.for({ value: 2 })).toThrow();
  expect(operation.for({ value: 2 })).toBe('new');
});
test('账号规范化与密码Unicode码点边界', () => {
  expect(accountValue(' ABC_1 ')).toBe('abc_1');
  expect(accountError('a')).toBeTruthy();
  expect(passwordError('😀'.repeat(6))).toBeUndefined();
  expect(passwordError('x'.repeat(129))).toBeTruthy();
  expect(passwordError('abc\ndef')).toBeTruthy();
  expect(passwordError('  abcdef  ')).toBeUndefined();
  expect(contactError('phone', '13800138000')).toBeUndefined();
  expect(contactError('email', 'bad')).toBeTruthy();
});
const base = 'https://accounts.example.com/password/reset';
const fragment = `#challenge=${'a'.repeat(32)}&secret=${'b'.repeat(43)}`;
test('仅接受精确白名单HTTPS链接和规范片段', () => {
  expect(parseResetLink(base + fragment, base)).toEqual({
    challengeId: 'a'.repeat(32),
    secret: 'b'.repeat(43),
  });
  expect(parseResetLink(base + fragment, undefined)).toBeUndefined();
  const invalid = [
    base.replace('https:', 'http:') + fragment,
    base.replace('accounts.', 'evil.') + fragment,
    base.replace('.com/', '.com:443/') + fragment,
    base.replace('https://', 'https://user@') + fragment,
    base + '?x=1' + fragment,
    base + '/extra' + fragment,
    base + fragment + '&other=x',
    base + fragment.replace('#challenge=', '#challenge=%61'),
    base + fragment.replace('&secret=', '&secret=%00'),
  ];
  invalid.forEach(url => expect(parseResetLink(url, base)).toBeUndefined());
});
test('损坏的安全存储格式被拒绝', () => {
  expect(() =>
    parseVault('{"active":{"token":"bad"},"revocations":[],"changes":[]}'),
  ).toThrow();
  expect(() => parseVault('null')).toThrow();
  expect(parseVault('{"revocations":[],"changes":[]}')).toEqual({
    revocations: [],
    changes: [],
  });
});
test('头像按原始Blob上传，保留Content-Type与请求身份', async () => {
  const http = jest.fn(async () => ({
    status: 200,
    ok: true,
    json: async () => ({ data: { saved: true } }),
  }));
  const client = new ApiClient({
    baseUrl: 'https://api.example.com',
    fetchImpl: http as unknown as typeof fetch,
  });
  const blob = new Blob(['bytes'], { type: 'image/png', lastModified: 0 });
  await client.putImage('/users/me/avatar', blob, {
    headers: { 'Content-Type': 'image/png', 'Idempotency-Key': 'same' },
  });
  const request = (http.mock.calls as unknown as [string, RequestInit][])[0][1];
  expect(request.body).toBe(blob);
  expect((request.headers as Headers).get('Content-Type')).toBe('image/png');
});
