import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { ConfigValidationError } from '../config/env.js';
import { unavailable } from './auth-error.js';
import { Inject, Injectable } from '@nestjs/common';

export const AUTH_CONFIG = Symbol('AUTH_CONFIG');
export interface AuthConfig {
  readonly mode: 'disabled' | 'test';
  // 缺省即关闭；可选字段使既有注入夹具不受本次环境例外影响。
  readonly directRegistration?: boolean;
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, Buffer>;
}

export function loadAuthConfig(source: NodeJS.ProcessEnv = process.env): AuthConfig {
  const mode = source['AUTH_DELIVERY_MODE'] ?? 'disabled';
  const direct = source['AUTH_DIRECT_REGISTRATION'] ?? 'disabled';
  const invalid = (): never => { throw new ConfigValidationError(['认证配置无效：检查投递模式、环境例外及 HMAC 密钥环']); };
  if ((mode !== 'disabled' && mode !== 'test') || (direct !== 'disabled' && direct !== 'enabled')) return invalid();
  const environment = source['NODE_ENV'] ?? '';
  const development = ['development', 'test'].includes(environment);
  if (mode === 'test' && !development) return invalid();
  if (direct === 'enabled' && !development) return invalid();
  const directRegistration = direct === 'enabled';
  const activeKeyId = source['AUTH_HMAC_ACTIVE_KEY_ID'] ?? '';
  const raw = source['AUTH_HMAC_KEYS'];
  // 开启环境例外时必须有密钥环：限流桶和幂等指纹不能退化为无保护。
  if (!directRegistration && mode === 'disabled' && raw === undefined && activeKeyId === '') {
    return { mode, directRegistration, activeKeyId, keys: new Map() };
  }
  try {
    const entries: unknown = JSON.parse(raw ?? '');
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return invalid();
    const keys = new Map<string, Buffer>();
    for (const [id, value] of Object.entries(entries)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return invalid();
      const key = Buffer.from(value, 'base64url');
      if (key.length !== 32 || key.toString('base64url') !== value) return invalid();
      keys.set(id, key);
    }
    if (!keys.has(activeKeyId) || keys.size > 8 ||
      new Set([...keys.values()].map((key) => key.toString('hex'))).size !== keys.size) return invalid();
    return { mode, directRegistration, activeKeyId, keys };
  } catch { return invalid(); }
}

export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

@Injectable()
export class AuthKeys {
  constructor(@Inject(AUTH_CONFIG) readonly config: AuthConfig) {}

  digest(id: string, purpose: 'challenge' | 'request' | 'rate', parts: readonly unknown[]): string {
    const root = this.config.keys.get(id);
    if (!root) throw unavailable();
    const key = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), `campus-ledger/auth/${purpose}/v1`, 32));
    return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  }

  keyFingerprint(id: string): string {
    const key = this.config.keys.get(id);
    if (!key) throw unavailable();
    return sha256(key);
  }
}

export function equalDigest(left: string, right: string): boolean {
  return /^[a-f0-9]{64}$/.test(left) && /^[a-f0-9]{64}$/.test(right) &&
    timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
