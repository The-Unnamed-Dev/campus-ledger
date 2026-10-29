/**
 * 对外错误码。
 *
 * 前三个是 #15 约定的最小集合；NOT_READY 用于就绪探针，
 * HTTP_ERROR 兜底其余状态码，避免把未映射的 4xx 一律报成 500。
 */
export const ErrorCode = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NOT_READY: 'NOT_READY',
  HTTP_ERROR: 'HTTP_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorResponseBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}

export interface SuccessResponseBody<T> {
  data: T;
}
