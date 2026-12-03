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
import { isAbsolute } from 'node:path';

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
  /**
   * 管理端入口路径；未配置表示未部署管理端，`GET /admin` 返回 404。
   *
   * 必须是同源绝对路径（ADR-03 §2.2）：后端不启用 CORS，跨源托管会让管理端的
   * 鉴权请求全部失败。因此这里拒绝完整 URL，而不是替部署方猜一个来源。
   */
  readonly adminConsoleUrl?: string;
  readonly backupExport?: BackupExportSettings;
}

export interface BackupExportSettings {
  readonly publishDir?: string;
  readonly auditDir?: string;
  readonly workerUrl?: string;
  readonly workerToken?: string;
  readonly workerTimeoutMs: number;
  readonly exportDir?: string;
  readonly exportEncryptionKey?: string;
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
  const adminConsoleUrl = readAdminConsoleUrl(source, issues);
  const backupExport = readBackupExportSettings(source, issues);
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
    ...(adminConsoleUrl === undefined ? {} : { adminConsoleUrl }),
    ...(backupExport === undefined ? {} : { backupExport }),
  };
}

/**
 * 校验管理端入口路径。
 *
 * 为什么要求「同源绝对路径」而不是允许完整 URL：
 * 后端没有 CORS，管理端与 API 必须同源（ADR-03 §2.2）。接受完整 URL 会让人
 * 以为跨源可用，配完才发现所有鉴权请求被浏览器拦掉；这里直接拒绝，把问题
 * 留在启动阶段而不是第一次登录时。
 *
 * 拒绝 `//host`：浏览器把它解析成协议相对的**跨源**地址，是与意图相反的值。
 */
function readAdminConsoleUrl(source: NodeJS.ProcessEnv, issues: string[]): string | undefined {
  const value = source['ADMIN_CONSOLE_URL'];
  if (value === undefined || value === '') return undefined;
  if (hasWhitespaceOrControl(value)) {
    issues.push('ADMIN_CONSOLE_URL 不得包含空白或控制字符');
    return undefined;
  }
  if (!value.startsWith('/') || value.startsWith('//')) {
    issues.push('ADMIN_CONSOLE_URL 必须是以单个 / 开头的同源绝对路径（如 /admin-console/）');
    return undefined;
  }
  const origin = 'https://admin-console.invalid';
  if (value.includes('\\')) {
    issues.push('ADMIN_CONSOLE_URL 必须是同源绝对路径且不得包含反斜杠');
    return undefined;
  }
  const target = new URL(value, origin);
  if (target.origin !== origin) {
    issues.push('ADMIN_CONSOLE_URL 必须是同源绝对路径');
    return undefined;
  }
  if (target.pathname.toLowerCase() === '/admin') {
    issues.push('ADMIN_CONSOLE_URL 不得重定向到入口 /admin');
    return undefined;
  }
  return value;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function readBackupDir(source: NodeJS.ProcessEnv, key: string, issues: string[]): string | undefined {
  const value = source[key];
  if (value === undefined || value === '') return undefined;
  if (hasWhitespaceOrControl(value) || !isAbsolute(value)) {
    issues.push(`${key} 必须是不含空白或控制字符的绝对路径`);
    return undefined;
  }
  return value;
}

function readBackupWorkerUrl(source: NodeJS.ProcessEnv, issues: string[]): string | undefined {
  const value = source['BACKUP_WORKER_URL'];
  if (value === undefined || value === '') return undefined;
  if (hasWhitespaceOrControl(value)) {
    issues.push('BACKUP_WORKER_URL 不得包含空白或控制字符');
    return undefined;
  }
  if (value.startsWith('unix:')) {
    const socketPath = value.slice(5);
    if (!socketPath.startsWith('/')) {
      issues.push('BACKUP_WORKER_URL 的 unix 套接字必须是绝对路径');
      return undefined;
    }
    return value;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error();
    }
    return value;
  } catch {
    issues.push('BACKUP_WORKER_URL 必须是本机回环 http:// 地址（不含凭据）或 unix:/ 路径');
    return undefined;
  }
}

function readBackupExportSettings(source: NodeJS.ProcessEnv, issues: string[]): BackupExportSettings | undefined {
  const keys = [
    'BACKUP_PUBLISH_DIR',
    'BACKUP_AUDIT_DIR',
    'BACKUP_WORKER_URL',
    'BACKUP_WORKER_TOKEN',
    'BACKUP_WORKER_TIMEOUT_MS',
    'BACKUP_EXPORT_DIR',
    'BACKUP_EXPORT_ENCRYPTION_KEY',
  ] as const;
  if (keys.every((key) => source[key] === undefined || source[key] === '')) {
    return undefined;
  }
  const publishDir = readBackupDir(source, 'BACKUP_PUBLISH_DIR', issues);
  const workerUrl = readBackupWorkerUrl(source, issues);
  const rawToken = source['BACKUP_WORKER_TOKEN'];
  let workerToken: string | undefined;
  if (rawToken !== undefined && rawToken !== '') {
    if (hasWhitespaceOrControl(rawToken) || rawToken.length < 16 || rawToken.length > 256) {
      issues.push('BACKUP_WORKER_TOKEN 必须是 16-256 位不含空白或控制字符的令牌');
    } else {
      workerToken = rawToken;
    }
  }
  const workerTimeoutMs = readBoundedInt(
    source,
    'BACKUP_WORKER_TIMEOUT_MS',
    30000,
    { min: 1000, max: 900000 },
    issues,
  );
  const exportDir = readBackupDir(source, 'BACKUP_EXPORT_DIR', issues);
  const auditDir = readBackupDir(source, 'BACKUP_AUDIT_DIR', issues) ?? exportDir;
  const rawKey = source['BACKUP_EXPORT_ENCRYPTION_KEY'];
  let exportEncryptionKey: string | undefined;
  if (rawKey !== undefined && rawKey !== '') {
    const decoded = Buffer.from(rawKey, 'base64url');
    if (decoded.length !== 32 || decoded.toString('base64url') !== rawKey) {
      issues.push('BACKUP_EXPORT_ENCRYPTION_KEY 必须是 32 字节的 base64url 密钥');
    } else {
      exportEncryptionKey = rawKey;
    }
  }
  const hasWorkerTokenRaw = rawToken !== undefined && rawToken !== '';
  const hasWorkerTimeoutRaw =
    source['BACKUP_WORKER_TIMEOUT_MS'] !== undefined && source['BACKUP_WORKER_TIMEOUT_MS'] !== '';
  if (
    (workerUrl !== undefined || publishDir !== undefined || hasWorkerTokenRaw || hasWorkerTimeoutRaw) &&
    (!workerUrl || !publishDir || !workerToken)
  ) {
    issues.push('启用受控备份 worker 时必须同时配置 BACKUP_WORKER_URL、BACKUP_WORKER_TOKEN 和 BACKUP_PUBLISH_DIR');
  }
  if ((exportDir !== undefined) !== (exportEncryptionKey !== undefined)) {
    issues.push('启用账户受控导出时必须同时配置 BACKUP_EXPORT_DIR 和 BACKUP_EXPORT_ENCRYPTION_KEY');
  }
  return {
    workerTimeoutMs,
    ...(auditDir === undefined ? {} : { auditDir }),
    ...(publishDir === undefined ? {} : { publishDir }),
    ...(workerUrl === undefined ? {} : { workerUrl }),
    ...(workerToken === undefined ? {} : { workerToken }),
    ...(exportDir === undefined ? {} : { exportDir }),
    ...(exportEncryptionKey === undefined ? {} : { exportEncryptionKey }),
  };
}

/**
 * 是否含空白或 C0/C1 控制字符。
 *
 * 不用正则字符类：`[\u0000-\u001f]` 会触发 no-control-regex，
 * 而这条规则要防的正是「在源码里藏控制字符」，不该被 lint 豁免绕过。
 */
function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || /\s/.test(character)) return true;
  }
  return false;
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
