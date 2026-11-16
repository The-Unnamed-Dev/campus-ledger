import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { ErrorCode } from '../common/errors/error-codes.js';

export const invalidReportRequest = (): HttpException =>
  new HttpException({ code: ErrorCode.INVALID_REQUEST, message: '请求参数无效' }, 400);

export const reportRateLimited = (): HttpException =>
  new HttpException(
    { code: ErrorCode.RATE_LIMITED, message: '导出请求过多，请稍后重试', details: { retryAfterSeconds: 1 } },
    429,
  );

export const reportLimitExceeded = (): HttpException =>
  new HttpException({ code: ErrorCode.REPORT_LIMIT_EXCEEDED, message: '报表数据量超过导出上限' }, 422);

export const reportAuthenticationFailed = (): AuthProblem => new AuthProblem('AUTHENTICATION_FAILED');

export const reportUnavailable = (): ServiceUnavailableException => new ServiceUnavailableException();
