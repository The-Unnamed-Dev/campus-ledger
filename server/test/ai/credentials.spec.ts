import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { AiCredentialCrypto, credentialEnvironment, credentialFingerprint } from '../../src/ai/ai-credential-crypto.js';
import { credentialOperationKey, parseCredentialChange } from '../../src/ai/ai-credential-input.js';
import { ManagedAiModelCredentials } from '../../src/ai/ai-model-credentials.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const original = { ...process.env };
afterEach(() => { process.env = { ...original }; });
const setup = () => { process.env.AI_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 42).toString('base64url'); return new AiCredentialCrypto(); };

describe('托管密钥加密边界', () => {
  it('随机 nonce、认证环境和篡改检测，不把密钥放入密文或错误', () => {
    const crypto = setup(), key = 'fixture-managed-private-key';
    const first = crypto.seal(key, 'test');
    expect(first).not.toBe(crypto.seal(key, 'test'));
    expect(first).not.toContain(key);
    expect(crypto.open(first, 'test')).toBe(key);
    expect(() => crypto.open(first, 'production')).toThrow('Service Unavailable');
    expect(() => crypto.open(first.slice(0, -3) + 'bad', 'test')).toThrow('Service Unavailable');
    process.env.AI_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 43).toString('base64url');
    expect(() => crypto.open(first, 'test')).toThrow('Service Unavailable');
  });

  it.each(['', 'invalid', Buffer.alloc(31).toString('base64url'), Buffer.alloc(32).toString('base64')])('非法主密钥失败关闭 %#', value => {
    process.env.AI_CREDENTIAL_ENCRYPTION_KEY = value;
    expect(() => new AiCredentialCrypto().seal('fixture-candidate-secret', 'test')).toThrow('Service Unavailable');
  });

  it('拒绝截短 GCM 认证标签、非法 nonce、额外字段与非规范编码', () => {
    const crypto = setup();
    const fields = crypto.seal('fixture-envelope-key', 'test').split('.');
    const shortenedTag = Buffer.from(fields[3]!, 'base64url').subarray(0, 4).toString('base64url');
    const malformed = [
      ['v2', ...fields.slice(1)], [...fields, 'extra'],
      [fields[0], fields[1], fields[2], shortenedTag],
      [fields[0], Buffer.alloc(11).toString('base64url'), fields[2], fields[3]],
      [fields[0], fields[1] + '=', fields[2], fields[3]],
      [fields[0], fields[1], fields[2] + '=', fields[3]],
      [fields[0], fields[1], fields[2], fields[3] + '='],
    ];
    for (const row of malformed) expect(() => crypto.open(row.join('.'), 'test')).toThrow('Service Unavailable');
  });

  it('环境隔离、稳定内部密钥身份及带主密钥的请求摘要', () => {
    const crypto = setup();
    process.env.NODE_ENV = 'test';
    expect(credentialEnvironment()).toBe('test');
    process.env.NODE_ENV = 'unknown';
    expect(() => credentialEnvironment()).toThrow();
    expect(credentialFingerprint('same')).toBe(credentialFingerprint('same'));
    expect(crypto.digest('candidate')).not.toBe(credentialFingerprint('candidate'));
    expect(crypto.digest('candidate')).not.toBe(crypto.digest('different'));
  });

  it('配置读取失败不会返回旧缓存或环境变量中的密钥', async () => {
    process.env.NODE_ENV = 'test'; process.env.AI_MODEL_ENABLED = 'true';
    process.env.AI_MODEL_DEFAULT_KEY_1 = 'fixture-environment-key';
    const read = jest.fn<() => Promise<never>>().mockRejectedValue(new Error('storage unavailable'));
    const tx = { $executeRaw: async () => 1, aiManagedCredential: { findMany: read } } as unknown as Prisma.TransactionClient;
    const provider = new ManagedAiModelCredentials({} as PrismaService, setup());
    await expect(provider.candidates(tx)).rejects.toThrow('storage unavailable');
  });
});

describe('管理员密钥请求', () => {
  it('规范载荷和幂等键，拒绝未知字段、无槽位和非法秘密', () => {
    expect(parseCredentialChange({ action: 'replace', revision: 7, slot: 255, key: 'fixture-valid-key' }))
      .toEqual({ action: 'replace', revision: 7, slot: 255, key: 'fixture-valid-key' });
    expect(credentialOperationKey('a'.repeat(128))).toBe('a'.repeat(128));
    for (const value of ['', 'a'.repeat(21), 'a'.repeat(129), 'unsafe/key']) expect(() => credentialOperationKey(value)).toThrow();
  });

  it.each([
    null, [], {}, { action: 'delete', revision: 0 },
    { action: 'add', revision: -1, key: 'fixture-valid-key' },
    { action: 'add', revision: 1.5, key: 'fixture-valid-key' },
    { action: 'add', revision: 0, key: 'short' },
    { action: 'add', revision: 0, key: 'x'.repeat(257) },
    { action: 'add', revision: 0, key: 'fixture-valid-key', userId: 'forged' },
    { action: 'disable', revision: 0, slot: 0 },
    { action: 'disable', revision: 0, slot: 256 },
    { action: 'disable', revision: 0, slot: 1, key: 'fixture-valid-key' },
    { action: 'replace', revision: 0, key: 'fixture-valid-key' },
  ])('非法请求失败且不回显载荷 %#', body => {
    expect(() => parseCredentialChange(body)).toThrow('密钥管理请求参数无效');
  });
});
