/**
 * 对外错误码。
 *
 * 前三个是 #15 约定的最小集合；NOT_READY 专用于就绪探针（由 NotReadyException 产出），
 * SERVICE_UNAVAILABLE 兜底其余 503，HTTP_ERROR 兜底其余 4xx，
 * 避免把未映射的状态码一律报成 500 或一律报成「数据库不可用」。
 */
export const ErrorCode = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NOT_READY: 'NOT_READY',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  HTTP_ERROR: 'HTTP_ERROR',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  CHALLENGE_INVALID: 'CHALLENGE_INVALID',
  REGISTRATION_UNAVAILABLE: 'REGISTRATION_UNAVAILABLE',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  REQUEST_IN_PROGRESS: 'REQUEST_IN_PROGRESS',
  RATE_LIMITED: 'RATE_LIMITED',
  CATEGORY_NAME_CONFLICT: 'CATEGORY_NAME_CONFLICT',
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
