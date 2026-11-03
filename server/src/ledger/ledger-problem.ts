import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes.js';

export type LedgerProblemCode =
  | typeof ErrorCode.CATEGORY_UNAVAILABLE
  | typeof ErrorCode.IDEMPOTENCY_CONFLICT
  | typeof ErrorCode.REQUEST_IN_PROGRESS
  | typeof ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE;

const PROBLEMS: Record<LedgerProblemCode, { status: number; message: string }> = {
  CATEGORY_UNAVAILABLE: { status: 400, message: '分类不可用' },
  IDEMPOTENCY_CONFLICT: { status: 409, message: '幂等键已用于不同请求' },
  REQUEST_IN_PROGRESS: { status: 409, message: '请求正在处理，请稍后使用原幂等键重试' },
  IDEMPOTENCY_RESULT_UNAVAILABLE: { status: 409, message: '原请求结果暂时无法安全恢复' },
};

export class LedgerProblem extends HttpException {
  constructor(readonly code: LedgerProblemCode) {
    const problem = PROBLEMS[code];
    super({ code, message: problem.message }, problem.status);
  }
}
