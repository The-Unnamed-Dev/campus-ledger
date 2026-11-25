/**
 * 运行时配置的读取与校验。
 *
 * 约定：错误信息只描述「哪个字段不满足什么规则」，绝不回显字段值——
 * 连接串里含账号密码，进入日志即泄露。
 *
 * 数据库相关的超时全部有显式默认值和合法区间，不依赖驱动的隐含默认值
 * （spec_01 第 6.1 节）：零值、负数、非法值一律拒绝，避免「无限等待」。
 */

import { createPublicKey } from 'node:crypto';

export type NodeEnv = 'development' | 'test' | 'production';

/** 从 DATABASE_URL 解析出的连接参数，连同显式超时与池大小。 */
export interface DatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  /** 建立单条连接的上限；超出即判失败，不无限重试。 */
  readonly connectTimeoutMs: number;
  /**
   * 已建连后 socket 无数据可读的最长等待。
   *
   * 这是「连接建立之后」唯一的有限等待保护：驱动层的 queryTimeout 只对
   * MariaDB ≥ 10.1.2 生效（内部是 SET max_statement_time），在 MySQL 上会把
   * 连接直接判为失败（ER_TIMEOUT_NOT_SUPPORTED），本项目的目标是 MySQL，
   * 因此只能用 socketTimeout。服务端不收包、不响应时，它到期即断开该连接。
   */
  readonly socketTimeoutMs: number;
  /** 从可信运维通道取得的 MySQL RSA 公钥；不允许在线自动拉取。 */
  readonly authRsaPublicKey?: string;
  /**
   * 连接池已被占满时，请求等待可用连接的上限。
   *
   * 注意：驱动在池内建连失败后会重试，直到本值到期才返回错误——
   * 因此「连不上」的最终表现由它决定，而不是 connectTimeoutMs。
   */
  readonly acquireTimeoutMs: number;
  readonly poolSize: number;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly port: number;
  /** 就绪探测的时间预算；超出即判为不就绪。 */
  readonly dbReadyTimeoutMs: number;
  readonly db: DatabaseSettings;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

const ALLOWED_NODE_ENVS: readonly NodeEnv[] = ['development', 'test', 'production'];

const DEFAULT_PORT = 8080;
const DEFAULT_READY_TIMEOUT_MS = 2000;
const DEFAULT_CONNECT_TIMEOUT_MS = 1000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 1500;
const DEFAULT_POOL_SIZE = 10;
const DEFAULT_SOCKET_TIMEOUT_MS = 30000;

const READY_TIMEOUT_RANGE = { min: 100, max: 30000 } as const;
const CONNECT_TIMEOUT_RANGE = { min: 100, max: 30000 } as const;
const ACQUIRE_TIMEOUT_RANGE = { min: 100, max: 60000 } as const;
const POOL_SIZE_RANGE = { min: 1, max: 50 } as const;
const SOCKET_TIMEOUT_RANGE = { min: 1000, max: 120000 } as const;

export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`配置校验失败：${issues.join('；')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

interface ParsedDatabase {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const issues: string[] = [];
  let authRsaPublicKey: string | undefined;
  const rawPublicKey = source['DB_AUTH_RSA_PUBLIC_KEY'];
  if (rawPublicKey !== undefined) {
    try {
      if (rawPublicKey.length > 8192 || !/^-----BEGIN (?:RSA )?PUBLIC KEY-----/.test(rawPublicKey.trim())) throw new Error();
      const publicKey = createPublicKey(rawPublicKey.replace(/\\n/g, '\n'));
      if (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
      authRsaPublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    } catch { issues.push('DB_AUTH_RSA_PUBLIC_KEY 必须是至少 2048 位的合法 RSA 公钥 PEM'); }
  }

  const rawNodeEnv = source['NODE_ENV'];
  if (rawNodeEnv === undefined || rawNodeEnv.trim() === '') {
    // 不给默认值：把 development 当缺省值，等于「生产环境漏设变量就静默按开发模式运行」。
    // 环境标识必须由部署方显式声明，缺失时启动即失败。
    issues.push('NODE_ENV 未设置（必须显式指定 development / test / production，无默认值）');
  } else if (!isNodeEnv(rawNodeEnv)) {
    issues.push(`NODE_ENV 必须是 ${ALLOWED_NODE_ENVS.join(' / ')} 之一`);
  }

  const port = readBoundedInt(source, 'PORT', DEFAULT_PORT, { min: 1, max: 65535 }, issues);

  const databaseUrl = source['DATABASE_URL'] ?? '';
  let parsed: ParsedDatabase | undefined;

  if (databaseUrl.trim() === '') {
    issues.push('DATABASE_URL 未设置');
  } else if (/[<>]/.test(databaseUrl)) {
    // .env.example 里的占位符能被 URL 解析器接受（主机合法、库名被百分号编码），
    // 只查格式会放过「照抄模板没改」的情况，这里显式拦下。
    issues.push('DATABASE_URL 仍包含模板占位符（尖括号），请填入实际连接信息');
  } else {
    const result = parseDatabaseUrl(databaseUrl);
    if (typeof result === 'string') {
      issues.push(result);
    } else {
      parsed = result;
    }
  }

  const dbReadyTimeoutMs = readBoundedInt(
    source,
    'DB_READY_TIMEOUT_MS',
    DEFAULT_READY_TIMEOUT_MS,
    READY_TIMEOUT_RANGE,
    issues,
  );
  const connectTimeoutMs = readBoundedInt(
    source,
    'DB_CONNECT_TIMEOUT_MS',
    DEFAULT_CONNECT_TIMEOUT_MS,
    CONNECT_TIMEOUT_RANGE,
    issues,
  );
  const acquireTimeoutMs = readBoundedInt(
    source,
    'DB_POOL_ACQUIRE_TIMEOUT_MS',
    DEFAULT_ACQUIRE_TIMEOUT_MS,
    ACQUIRE_TIMEOUT_RANGE,
    issues,
  );
  const poolSize = readBoundedInt(source, 'DB_POOL_SIZE', DEFAULT_POOL_SIZE, POOL_SIZE_RANGE, issues);
  const socketTimeoutMs = readBoundedInt(
    source,
    'DB_SOCKET_TIMEOUT_MS',
    DEFAULT_SOCKET_TIMEOUT_MS,
    SOCKET_TIMEOUT_RANGE,
    issues,
  );

  for (const name of ['ENGAGEMENT_ENABLED', 'ENGAGEMENT_CHECK_INS_ENABLED', 'ENGAGEMENT_RESERVATIONS_ENABLED', 'ENGAGEMENT_CONSUMER_ENABLED']) {
    if (source[name] !== undefined && !['true', 'false'].includes(source[name])) issues.push(`${name} 只允许 true 或 false`);
  }
  if (issues.length > 0 || parsed === undefined) {
    throw new ConfigValidationError(issues.length > 0 ? issues : ['DATABASE_URL 不可用']);
  }

  return {
    nodeEnv: rawNodeEnv as NodeEnv,
    port,
    dbReadyTimeoutMs,
    db: {
      host: parsed.host,
      port: parsed.port,
      user: parsed.user,
      password: parsed.password,
      database: parsed.database,
      connectTimeoutMs,
      acquireTimeoutMs,
      poolSize,
      socketTimeoutMs,
      ...(authRsaPublicKey === undefined ? {} : { authRsaPublicKey }),
    },
  };
}

function isNodeEnv(value: string): value is NodeEnv {
  return (ALLOWED_NODE_ENVS as readonly string[]).includes(value);
}

function readBoundedInt(
  source: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  range: { min: number; max: number },
  issues: string[],
): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  // Number('Infinity') 得到 Infinity，Number('') 为 0：都会被 !Number.isInteger 拦下。
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    issues.push(
      `${key} 必须是 ${range.min}-${range.max} 之间的整数（默认 ${fallback}），零值与无限等待不被接受`,
    );
    return fallback;
  }
  return value;
}

/**
 * 解析 mysql:// 连接串。
 *
 * 返回错误描述字符串而不是抛异常：调用方要一次收集全部问题再统一失败。
 * 描述里不包含连接串内容——用户名密码可能就在里面。
 */
function parseDatabaseUrl(value: string): ParsedDatabase | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'DATABASE_URL 必须是合法的 mysql:// 连接串（含主机与库名）';
  }

  if (url.protocol !== 'mysql:' || url.hostname === '') {
    return 'DATABASE_URL 必须是合法的 mysql:// 连接串（含主机与库名）';
  }

  const database = decodeUrlPart(url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname);
  if (database === undefined) {
    return 'DATABASE_URL 中的库名包含非法百分号编码';
  }
  if (database === '') {
    return 'DATABASE_URL 缺少数据库名';
  }

  const user = decodeUrlPart(url.username);
  const password = decodeUrlPart(url.password);
  if (user === undefined || password === undefined) {
    return 'DATABASE_URL 中的账号或密码包含非法百分号编码';
  }

  const rawPort = url.port === '' ? '3306' : url.port;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return 'DATABASE_URL 中的端口必须是 1-65535 之间的整数';
  }

  return { host: url.hostname, port, user, password, database };
}

function decodeUrlPart(part: string): string | undefined {
  if (part === '') {
    return '';
  }
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}
