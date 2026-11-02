import { generateKeyPairSync } from 'node:crypto';
import { loadConfig } from '../../src/config/env.js';
import { toPoolConfig } from '../../src/prisma/pool-config.js';

describe('MySQL 公钥固定配置', () => {
  const env = { NODE_ENV: 'test', DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:3306/fixture' };
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKey = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  it('合法公钥以内联 PEM 传给驱动，不作为文件路径或自动拉取配置', () => {
    for (const input of [publicKey, publicKey.replace(/\n/g, '\\n')]) {
      const config = toPoolConfig(loadConfig({ ...env, DB_AUTH_RSA_PUBLIC_KEY: input }).db);
      expect(config.cachingRsaPublicKey).toBe(publicKey);
      expect(config.rsaPublicKey).toBe(publicKey);
      expect(config.allowPublicKeyRetrieval).toBe(false);
    }
    expect(toPoolConfig(loadConfig(env).db)).not.toHaveProperty('cachingRsaPublicKey');
  });
  it('私钥、其他算法、短密钥、过大和非法输入不回显即拒绝', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const short = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const inputs = ['', 'private-synthetic-marker', 'x'.repeat(8193),
      rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ec.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      short.publicKey.export({ type: 'spki', format: 'pem' }).toString()];
    for (const input of inputs) {
      try { loadConfig({ ...env, DB_AUTH_RSA_PUBLIC_KEY: input }); throw new Error('未拒绝非法公钥'); }
      catch (error) {
        expect((error as Error).message).toContain('DB_AUTH_RSA_PUBLIC_KEY');
        expect((error as Error).message).not.toContain('private-synthetic-marker');
      }
    }
  });
});
