import { API_BASE_URL, resolveApiBaseUrl } from './config';
import { receiveEventStream } from './eventStream';

// 对齐 #15：成功为 { data }，错误为 { error: { code, message, details? } }。
export interface ApiSuccess<T> {
  data: T;
}

export class ApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;
  readonly unauthorizedCallbackError?: ApiError;
  readonly retryAfterSeconds?: number;

  constructor(
    code: string,
    message: string,
    status?: number,
    details?: unknown,
    unauthorizedCallbackError?: ApiError,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.unauthorizedCallbackError = unauthorizedCallbackError;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type TokenProvider = () =>
  | string
  | null
  | undefined
  | Promise<string | null | undefined>;

export interface ApiClientOptions {
  baseUrl?: string;
  tokenProvider?: TokenProvider;
  onUnauthorized?: () => void | Promise<void>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  beforeRequest?: () => void;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  rawBody?: Blob;
  timeoutMs?: number;
  expectedStatus?: number;
}

// 写方法的请求体直传第二参，其余选项走 options。
export type WriteOptions = Omit<RequestOptions, 'body'>;

const DEFAULT_TIMEOUT_MS = 15000;

export class ApiClient {
  private readonly baseUrl: string;
  private readonly tokenProvider?: TokenProvider;
  private readonly onUnauthorized?: () => void | Promise<void>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly beforeRequest?: () => void;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = resolveApiBaseUrl(options.baseUrl ?? API_BASE_URL);
    this.tokenProvider = options.tokenProvider;
    this.onUnauthorized = options.onUnauthorized;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.beforeRequest = options.beforeRequest;
  }

  get<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('GET', path, options);
  }
  getImage(path: string, options: RequestOptions = {}): Promise<Blob> {
    return this.request<Blob>('GET', path, {
      ...options,
      headers: {
        ...options.headers,
        Accept: 'image/png,image/jpeg',
        'Cache-Control': 'no-store',
      },
      responseType: 'blob',
    });
  }

  getFile(
    path: string,
    file: { name: string; mime: string; maxBytes: number },
    options: RequestOptions = {},
  ): Promise<Blob> {
    return this.request('GET', path, {
      ...options,
      headers: { ...options.headers, Accept: file.mime, 'Cache-Control': 'no-store' },
      readSuccess: async (response, signal) => {
        const length = response.headers.get('Content-Length') ?? '';
        const bytes = Number(length);
        const mime = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
        const name = /^attachment\s*;\s*filename\s*=\s*"([^"]+)"\s*$/i
          .exec(response.headers.get('Content-Disposition') ?? '')?.[1];
        const invalid = new ApiError('INVALID_FILE', '报表文件无效或下载不完整');
        if (response.status !== 200 || mime !== file.mime || name !== file.name ||
            !/^[1-9]\d*$/.test(length) || bytes > file.maxBytes) {
          throw invalid;
        }
        const blob = await response.blob();
        if (signal.aborted || blob.size !== bytes ||
            (blob.type && blob.type.split(';')[0].trim().toLowerCase() !== file.mime)) {
          (blob as Blob & { close?: () => void }).close?.();
          throw invalid;
        }
        return blob;
      },
    });
  }

  post<T>(
    path: string,
    body?: unknown,
    options: WriteOptions = {},
  ): Promise<T> {
    return this.request<T>('POST', path, { ...options, body });
  }

  put<T>(path: string, body?: unknown, options: WriteOptions = {}): Promise<T> {
    return this.request<T>('PUT', path, { ...options, body });
  }

  putEventStream(
    path: string,
    body: unknown,
    onText: (text: string) => void,
    options: WriteOptions = {},
  ): Promise<void> {
    return this.request('PUT', path, {
      ...options,
      body,
      headers: { ...options.headers, Accept: 'text/event-stream' },
      transport: (url, init) => receiveEventStream(url, init ?? {}, onText),
      expectedStatus: 200,
      readSuccess: async response => {
        if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
          throw new ApiError('INVALID_RESPONSE', '未收到问答事件流', response.status);
        }
      },
    });
  }

  putImage<T>(path: string, image: Blob, options: RequestOptions): Promise<T> {
    return this.request<T>('PUT', path, { ...options, rawBody: image });
  }

  patch<T>(
    path: string,
    body?: unknown,
    options: WriteOptions = {},
  ): Promise<T> {
    return this.request<T>('PATCH', path, { ...options, body });
  }

  delete<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return this.request<T>('DELETE', path, options);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: RequestOptions & {
      body?: unknown;
      responseType?: 'blob';
      readSuccess?: (response: Response, signal: AbortSignal) => Promise<T>;
      transport?: (url: string, init?: Parameters<typeof fetch>[1]) => Promise<Response>;
    },
  ): Promise<T> {
    // 路径必须在配置的 API 主机内，避免缺少斜杠时 @host 等输入改写 authority。
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new ApiError('INVALID_PATH', 'API 路径必须以单个 / 开头');
    }
    if (options.signal?.aborted) {
      throw new ApiError('ABORTED', '请求已被调用方取消');
    }
    const controller = new AbortController();
    let cancellationError: ApiError | undefined;
    let rejectCancellation!: (error: ApiError) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    const cancel = (error: ApiError) => {
      if (cancellationError) {
        return;
      }
      cancellationError = error;
      rejectCancellation(error);
      controller.abort();
    };
    const timer = setTimeout(
      () => cancel(new ApiError('TIMEOUT', '请求超时')),
      options.timeoutMs ?? this.timeoutMs,
    );
    const onCallerAbort = () =>
      cancel(new ApiError('ABORTED', '请求已被调用方取消'));
    options.signal?.addEventListener('abort', onCallerAbort);

    try {
      const token = await Promise.race([
        Promise.resolve()
          .then(() => this.tokenProvider?.())
          .catch(() => {
            // 不暴露 provider 原始异常，避免其携带令牌或存储细节。
            throw new ApiError('TOKEN_PROVIDER_ERROR', '无法获取请求令牌');
          }),
        cancellation,
      ]);
      // provider 在取消后才完成时，绝不能继续发送写请求。
      if (cancellationError) {
        throw cancellationError;
      }
      // Headers/set 按大小写无关语义覆盖，避免 RN 将同名头拼接成多个值。
      const headers = new Headers({ Accept: 'application/json' });
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        headers.set(name, value);
      }
      if (options.body !== undefined) {
        headers.set('Content-Type', 'application/json');
      }
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      let body: string | Blob | undefined = options.rawBody;
      if (options.body !== undefined) {
        try {
          body = JSON.stringify(options.body);
          if (body === undefined) {
            throw new Error('Not a JSON body');
          }
        } catch {
          // 序列化发生在发送前；原始异常可能包含请求体或敏感字段。
          throw new ApiError('INVALID_REQUEST_BODY', '请求体无法序列化为 JSON');
        }
      }
      // 自定义 toJSON 也可能同步触发调用方取消，不能继续发送写请求。
      if (cancellationError) {
        throw cancellationError;
      }
      this.beforeRequest?.();
      const response = await Promise.race([
        (options.transport ?? this.fetchImpl)(`${this.baseUrl}${path}`, {
          method,
          headers,
          body,
          signal: controller.signal,
        }),
        cancellation,
      ]);
      if (cancellationError) {
        throw cancellationError;
      }
      if (response.ok && options.expectedStatus !== undefined && response.status !== options.expectedStatus) {
        throw new ApiError('INVALID_RESPONSE', '成功响应状态不符合接口约定', response.status);
      }
      return await Promise.race([
        response.ok && options.readSuccess
          ? options.readSuccess(response, controller.signal)
          : this.handleResponse<T>(response, options.responseType),
        cancellation,
      ]);
    } catch (error) {
      if (cancellationError) {
        throw cancellationError;
      }
      if (error instanceof ApiError) {
        throw error;
      }
      // 底层 fetch 异常也可能带请求信息，不回显原始异常。
      throw new ApiError('NETWORK_ERROR', '网络请求失败');
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private async handleResponse<T>(
    response: Response,
    responseType?: 'blob',
  ): Promise<T> {
    if (response.status === 204 || response.status === 205) {
      if (response.ok) {
        return undefined as T;
      }
    }

    if (response.ok) {
      if (responseType === 'blob') {
        const mime = (response.headers.get('Content-Type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const blob = await response.blob();
        if (
          !blob.size ||
          blob.size > 2097152 ||
          !['image/png', 'image/jpeg'].includes(mime) ||
          (blob.type && blob.type.split(';')[0].trim().toLowerCase() !== mime)
        ) {
          throw new ApiError('INVALID_IMAGE', '头像内容无效');
        }
        // RN Android 的网络 Blob 仅含 blobId/offset/size；为 FileReader 保留经校验的响应 MIME。
        return (
          blob.type === mime ? blob : blob.slice(0, blob.size, mime)
        ) as T;
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ApiError(
          'INVALID_RESPONSE',
          '成功响应不是有效 JSON',
          response.status,
        );
      }
      if (isRecord(payload) && 'data' in payload) {
        return payload.data as T;
      }
      throw new ApiError(
        'INVALID_RESPONSE',
        '响应缺少统一成功结构',
        response.status,
      );
    }

    let unauthorizedCallbackError: ApiError | undefined;
    if (response.status === 401) {
      // 只触发预留回调；登出/刷新令牌由后续 issue 实现。
      try {
        await this.onUnauthorized?.();
      } catch {
        unauthorizedCallbackError = new ApiError(
          'UNAUTHORIZED_CALLBACK_ERROR',
          '401 回调执行失败',
        );
      }
    }

    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch {
      throw new ApiError(
        'INVALID_RESPONSE',
        '无法读取错误响应',
        response.status,
        undefined,
        unauthorizedCallbackError,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      // 非 JSON 错误响应（网关、代理页面等）：保留状态码与文本片段。
      throw new ApiError(
        'UNEXPECTED_ERROR_FORMAT',
        bodyText.slice(0, 200) || '非 JSON 错误响应',
        response.status,
        undefined,
        unauthorizedCallbackError,
      );
    }

    const retryAfter = response.status === 429 ? response.headers?.get('Retry-After') : null;
    const seconds = retryAfter && /^[0-9]+$/.test(retryAfter) ? Number(retryAfter) : undefined;
    const errorBody = isRecord(parsed) ? parsed.error : undefined;
    if (
      isRecord(errorBody) &&
      typeof errorBody.code === 'string' &&
      errorBody.code.length > 0 &&
      typeof errorBody.message === 'string' &&
      errorBody.message.length > 0
    ) {
      throw new ApiError(
        errorBody.code,
        errorBody.message,
        response.status,
        errorBody.details,
        unauthorizedCallbackError,
        seconds !== undefined && Number.isSafeInteger(seconds) ? seconds : undefined,
      );
    }
    throw new ApiError(
      'UNEXPECTED_ERROR_FORMAT',
      '服务端返回非法错误结构',
      response.status,
      undefined,
      unauthorizedCallbackError,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 说明：本 client 不做任何自动重试（尤其 POST 等非幂等写请求），
// 重试策略由调用方显式实现，避免重复提交。
