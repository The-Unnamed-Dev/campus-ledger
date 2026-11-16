import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../errors/error-codes.js';

export interface QueryRequestLike {
  body?: unknown;
  headers: { 'content-length'?: string; 'transfer-encoding'?: string };
}

export function invalidRequest(): HttpException {
  return new HttpException({ code: ErrorCode.INVALID_REQUEST, message: '请求参数无效' }, 400);
}

/**
 * GET 查询接口不接受请求体。除 JSON 体以外，也拒绝 chunked 及非零 content-length，
 * 避免解析器忽略的载荷被当成合法查询。
 */
export function rejectQueryBody(request: QueryRequestLike): void {
  if (
    request.headers['transfer-encoding'] !== undefined ||
    (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')
  ) {
    throw invalidRequest();
  }
  if (
    request.body !== undefined &&
    (request.body === null ||
      typeof request.body !== 'object' ||
      Array.isArray(request.body) ||
      Object.keys(request.body).length !== 0)
  ) {
    throw invalidRequest();
  }
}
