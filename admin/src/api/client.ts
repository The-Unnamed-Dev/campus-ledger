/**
 * 后端 HTTP 客户端。
 *
 * 契约来源：docs/api/issue-106-announcements.md 与 server/src/common/http/response.interceptor.ts。
 * 成功响应统一为 `{ data }`，错误统一为 `{ error: { code, message, details? } }`。
 *
 * 三个约束决定了这里的写法：
 * 1. 令牌只在内存里（ADR-03 §2.2 第 5 条）：不写 localStorage，刷新即登出。
 * 2. 401/403 是「会话不再有效」而非「可重试」：必须登出并提示，不能吞掉继续轮询。
 * 3. 写操作必须带幂等键，且重试复用同一个键（server/AGENTS.md §1.4）。
 */

/** 后端错误码中管理端需要区分处理的部分。其余按 message 直接展示。 */
export const ErrorCodes = {
  ADMIN_REQUIRED: 'ADMIN_REQUIRED',
  ANNOUNCEMENT_INVALID: 'ANNOUNCEMENT_INVALID',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  EXPORT_LIMIT_EXCEEDED: 'EXPORT_LIMIT_EXCEEDED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  REQUEST_IN_PROGRESS: 'REQUEST_IN_PROGRESS',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes] | (string & {});

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(status: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * 会话失效：401/403 表示「这次请求没有权限」，重试没有意义，必须登出。
 *
 * 判定集中在 `classifyFailure`（announcements/pending.ts）一处，这里只提供
 * 读路径需要的谓词，避免两套规则各自演化。
 */
export function isSessionInvalid(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/** 单次请求的上限；超时按「结果未确认」处理。 */
const DEFAULT_TIMEOUT_MS = 15000;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  /** 写操作必填。重试必须复用同一个键。 */
  idempotencyKey?: string;
  /**
   * 显式指定本次请求使用的令牌。
   *
   * 唯一的用途是登出：撤销会话时必须带着**即将被清掉的那个**令牌，
   * 否则服务端收到的是一个无凭据的请求，返回 401，会话留在服务端不撤销。
   * 传 `null` 表示本次请求不带令牌（覆盖实例上已设置的令牌）。
   */
  token?: string | null;
  /** 覆盖默认超时，登录等交互路径需要更短或更长的预算。 */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  /** 同源部署时用相对路径（ADR-03 §2.2）；跨源需要单独的 CORS 决策。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface SuccessBody<T> {
  data: T;
}

interface ErrorBody {
  error?: { code?: unknown; message?: unknown; details?: unknown };
}

function isSuccessBody<T>(value: unknown): value is SuccessBody<T> {
  return typeof value === 'object' && value !== null && 'data' in value;
}

/**
 * 从错误响应体里取出可展示的信息。
 *
 * 服务端 5xx 只回固定文案（见 AllExceptionsFilter），因此这里的兜底文案
 * 不需要猜内部原因，也不应把响应原文拼进提示。
 */
function toApiError(status: number, payload: unknown): ApiError {
  const body = payload as ErrorBody | null;
  const code = typeof body?.error?.code === 'string' ? body.error.code : `HTTP_${status}`;
  const message =
    typeof body?.error?.message === 'string' && body.error.message !== ''
      ? body.error.message
      : `请求失败（HTTP ${status}）`;
  return new ApiError(status, code, message, body?.error?.details);
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private token: string | null = null;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? '';
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 令牌只存在于本实例的内存字段中；没有持久化入口是刻意的。 */
  setToken(token: string | null): void {
    this.token = token;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers = new Headers();
    headers.set('Accept', 'application/json');
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    // 显式 token 优先于实例令牌；`null` 表示明确不带令牌。
    const token = options.token === undefined ? this.token : options.token;
    if (token !== null) headers.set('Authorization', `Bearer ${token}`);
    if (options.idempotencyKey !== undefined) headers.set('Idempotency-Key', options.idempotencyKey);

    // 超时与外部取消合并：任一触发都要中断请求，避免界面永久停在「正在发布」。
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
    const onAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      controller.signal.throwIfAborted();
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: controller.signal,
        // 令牌在请求头里，不能让浏览器把响应缓存成公共副本。
        cache: 'no-store',
      });
      if (response.status === 204) return undefined as T;

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (controller.signal.aborted) throw error;
        // 代理错误页可按已有 HTTP 状态归因，成功响应缺少正文时结果仍未确认。
        throw new ApiError(
          response.ok ? 0 : response.status,
          ErrorCodes.SERVICE_UNAVAILABLE,
          '服务返回了无法解析的响应，操作结果未确认',
        );
      }

      if (!response.ok) throw toApiError(response.status, payload);
      if (!isSuccessBody<T>(payload)) {
        throw new ApiError(response.status, ErrorCodes.SERVICE_UNAVAILABLE, '服务响应不符合接口契约');
      }
      return payload.data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const reason = options.signal?.aborted === true
        ? '请求已取消，操作结果未确认'
        : controller.signal.aborted ? '请求超时，操作结果未确认' : '网络中断，操作结果未确认';
      throw new ApiError(0, ErrorCodes.SERVICE_UNAVAILABLE, reason, error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async requestBlob(path: string, options: Omit<RequestOptions, 'body'> = {}): Promise<{ blob: Blob; filename: string }> {
    const headers = new Headers();
    const token = options.token === undefined ? this.token : options.token;
    if (token !== null) headers.set('Authorization', `Bearer ${token}`);

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
    const onAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      controller.signal.throwIfAborted();
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new ApiError(response.status, ErrorCodes.SERVICE_UNAVAILABLE, '下载失败，请稍后核对任务状态');
        }
        throw toApiError(response.status, payload);
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const matched = /filename="?([a-zA-Z0-9._-]+)"?/i.exec(disposition);
      const filename = matched?.[1] ?? 'artifact.bin';
      const blob = await response.blob();
      return { blob, filename };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const reason = options.signal?.aborted === true
        ? '下载已取消'
        : controller.signal.aborted ? '下载超时，请重试' : '网络中断，下载失败';
      throw new ApiError(0, ErrorCodes.SERVICE_UNAVAILABLE, reason, error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * 生成幂等键。
 *
 * 后端要求 22–128 个 URL 安全字符（server/src/auth/registration.dto.ts requestKey）。
 * crypto.randomUUID() 是 36 字符的 UUID，只含 [0-9a-f-]，满足长度与字符集要求。
 */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}
