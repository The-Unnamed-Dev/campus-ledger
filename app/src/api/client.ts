import { API_BASE_URL } from './config';

// 对齐 #15：成功为 { data }，错误为 { error: { code, message, details? } }。
export interface ApiSuccess<T> {
  data: T;
}

export class ApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status?: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export type TokenProvider = () => string | null | undefined | Promise<string | null | undefined>;

export interface ApiClientOptions {
  baseUrl?: string;
  tokenProvider?: TokenProvider;
  onUnauthorized?: () => void;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

// 写方法的请求体直传第二参，其余选项走 options。
export type WriteOptions = Omit<RequestOptions, 'body'>;

const DEFAULT_TIMEOUT_MS = 15000;

export class ApiClient {
  private readonly baseUrl: string;
  private readonly tokenProvider?: TokenProvider;
  private readonly onUnauthorized?: () => void;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
    this.tokenProvider = options.tokenProvider;
    this.onUnauthorized = options.onUnauthorized;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('GET', path, options);
  }

  post<T>(path: string, body?: unknown, options: WriteOptions = {}): Promise<T> {
    return this.request<T>('POST', path, { ...options, body });
  }

  put<T>(path: string, body?: unknown, options: WriteOptions = {}): Promise<T> {
    return this.request<T>('PUT', path, { ...options, body });
  }

  patch<T>(path: string, body?: unknown, options: WriteOptions = {}): Promise<T> {
    return this.request<T>('PATCH', path, { ...options, body });
  }

  delete<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('DELETE', path, options);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: RequestOptions & { body?: unknown },
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onCallerAbort);

    const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const token = this.tokenProvider ? await this.tokenProvider() : undefined;
    // 有令牌才带 Authorization；无令牌不伪造登录态，也不输出令牌日志。
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
      return await this.handleResponse<T>(response);
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw new ApiError('ABORTED', '请求已被调用方取消');
      }
      if (timedOut) {
        throw new ApiError('TIMEOUT', '请求超时');
      }
      const reason = error instanceof Error ? error.message : undefined;
      throw new ApiError('NETWORK_ERROR', '网络请求失败', undefined, reason);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private async handleResponse<T>(response: Response): Promise<T> {
    if (response.status === 204 || response.status === 205) {
      if (response.ok) {
        return undefined as T;
      }
    }

    if (response.ok) {
      const payload = (await response.json()) as { data?: T };
      if (payload && typeof payload === 'object' && 'data' in payload) {
        return payload.data as T;
      }
      throw new ApiError('INVALID_RESPONSE', '响应缺少统一成功结构', response.status);
    }

    if (response.status === 401) {
      // 只触发预留回调；登出/刷新令牌由后续 issue 实现。
      this.onUnauthorized?.();
    }

    const bodyText = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      // 非 JSON 错误响应（网关、代理页面等）：保留状态码与文本片段。
      throw new ApiError('UNEXPECTED_ERROR_FORMAT', bodyText.slice(0, 200) || '非 JSON 错误响应', response.status);
    }

    const errorBody = (parsed as { error?: { code?: string; message?: string; details?: unknown } }).error;
    if (errorBody && typeof errorBody === 'object') {
      throw new ApiError(
        errorBody.code ?? 'UNKNOWN_ERROR',
        errorBody.message ?? '服务端返回错误',
        response.status,
        errorBody.details,
      );
    }
    throw new ApiError('UNKNOWN_ERROR', '服务端返回未知错误结构', response.status);
  }
}

// 说明：本 client 不做任何自动重试（尤其 POST 等非幂等写请求），
// 重试策略由调用方显式实现，避免重复提交。
