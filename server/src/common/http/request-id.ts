import { randomBytes } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { redactSensitive } from '../logging/redact.js';

export const REQUEST_ID_HEADER = 'X-Request-Id';

const REQUEST_ID_SYMBOL = Symbol('campus-ledger.requestId');
const REQUEST_TRACKING_INSTALLED = Symbol('campus-ledger.requestTrackingInstalled');
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

interface HttpRequestLike {
  method?: string;
  url?: string;
  headers?: Record<string, string | readonly string[] | undefined>;
  [REQUEST_ID_SYMBOL]?: string;
}

interface HttpResponseLike {
  statusCode: number;
  writableFinished?: boolean;
  setHeader(name: string, value: string): void;
  on(event: 'finish' | 'close', listener: () => void): void;
}

/**
 * 校验并归一化入站请求追踪 ID；缺失、多值或含非法字符时生成 32 位十六进制随机 ID，
 * 避免日志注入与伪造多头绕过。
 */
export function resolveRequestId(headerValue: string | readonly string[] | undefined): string {
  const candidate =
    typeof headerValue === 'string'
      ? headerValue.trim()
      : Array.isArray(headerValue) && headerValue.length === 1 && typeof headerValue[0] === 'string'
        ? headerValue[0].trim()
        : '';

  if (VALID_REQUEST_ID.test(candidate)) {
    return candidate;
  }
  return randomBytes(16).toString('hex');
}

export function getRequestId(request: unknown): string | undefined {
  if (typeof request !== 'object' || request === null) {
    return undefined;
  }
  const value = (request as HttpRequestLike)[REQUEST_ID_SYMBOL];
  return typeof value === 'string' ? value : undefined;
}

function safePathname(rawUrl: string | undefined): string {
  if (!rawUrl) {
    return '/';
  }
  if (rawUrl.startsWith('//')) {
    const queryOrHash = rawUrl.search(/[?#]/);
    return queryOrHash === -1 ? rawUrl : rawUrl.slice(0, queryOrHash);
  }
  try {
    return new URL(rawUrl, 'http://internal.invalid').pathname;
  } catch {
    const queryOrHash = rawUrl.search(/[?#]/);
    return queryOrHash === -1 ? rawUrl : rawUrl.slice(0, queryOrHash) || '/';
  }
}

/**
 * 装配请求追踪与安全响应基础规则：
 * 1. 关闭 Express 默认 `X-Powered-By` 响应头；
 * 2. 为全站每个 HTTP 响应写入唯一 `X-Request-Id`；
 * 3. 在响应完成或提前中断（如 SSE 断连）时记录不含 query 凭据的单行脱敏访问日志。
 */
export function installRequestTracking(app: INestApplication): void {
  const adapter = app.getHttpAdapter?.();
  const instance = adapter?.getInstance?.() as
    | ({ disable?: (setting: string) => void } & Record<symbol, unknown>)
    | undefined;
  const guardTarget = instance ?? (app as unknown as Record<symbol, unknown>);
  if (guardTarget[REQUEST_TRACKING_INSTALLED] === true) {
    return;
  }
  guardTarget[REQUEST_TRACKING_INSTALLED] = true;
  instance?.disable?.('x-powered-by');

  const logger = new Logger('HttpRequest');
  app.use((req: HttpRequestLike, res: HttpResponseLike, next: () => void) => {
    const requestId = resolveRequestId(req.headers?.['x-request-id']);
    req[REQUEST_ID_SYMBOL] = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);

    const startedAt = Date.now();
    let logged = false;
    const logOnce = (aborted: boolean): void => {
      if (logged) {
        return;
      }
      logged = true;
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const method = req.method ?? 'UNKNOWN';
      const path = safePathname(req.url);
      const outcome = aborted ? `aborted(${res.statusCode})` : String(res.statusCode);
      // requestId 已通过严格字母数字正则校验，置于 redactSensitive 之外避免前导 1+10 位数字被误当作手机号脱敏。
      logger.log(`[req=${requestId}] ${redactSensitive(`${method} ${path} ${outcome} ${elapsedMs}ms`)}`);
    };

    res.on('finish', () => logOnce(false));
    res.on('close', () => {
      if (res.writableFinished !== true) {
        logOnce(true);
      }
    });

    next();
  });
}
