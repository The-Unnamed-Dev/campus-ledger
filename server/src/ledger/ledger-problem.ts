import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes.js';

export type LedgerProblemCode =
  | typeof ErrorCode.CATEGORY_UNAVAILABLE
  | typeof ErrorCode.IDEMPOTENCY_CONFLICT
  | typeof ErrorCode.REQUEST_IN_PROGRESS
  | typeof ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE
  | typeof ErrorCode.LEDGER_TEMPORARILY_UNAVAILABLE
  | typeof ErrorCode.LEDGER_RESULT_UNKNOWN
  | typeof ErrorCode.INVALID_IDEMPOTENCY_KEY
  | typeof ErrorCode.INVALID_REQUEST
  | typeof ErrorCode.INVALID_SCENE
  | typeof ErrorCode.INVALID_AMOUNT
  | typeof ErrorCode.INVALID_BUSINESS_DATE
  | typeof ErrorCode.INVALID_DIRECTION
  | typeof ErrorCode.LEDGER_VERSION_CONFLICT
  | typeof ErrorCode.NOT_FOUND;

const PROBLEMS: Record<LedgerProblemCode, { status: number; message: string }> = {
  CATEGORY_UNAVAILABLE: { status: 400, message: '分类不可用' },
  IDEMPOTENCY_CONFLICT: { status: 409, message: '幂等键已用于不同请求' },
  REQUEST_IN_PROGRESS: { status: 409, message: '请求正在处理，请稍后使用原幂等键重试' },
  IDEMPOTENCY_RESULT_UNAVAILABLE: { status: 409, message: '原请求结果无法安全恢复，请查询账目或人工核对' },
  LEDGER_TEMPORARILY_UNAVAILABLE: { status: 503, message: '记账暂时不可用，请稍后使用原幂等键重试' },
  LEDGER_RESULT_UNKNOWN: { status: 503, message: '记账结果未确认，请使用原身份、原幂等键和原载荷重试' },
  INVALID_REQUEST: { status: 400, message: '请求参数无效' },
  INVALID_SCENE: { status: 400, message: '收入账目不支持餐饮场景' },
  INVALID_AMOUNT: { status: 400, message: '金额格式或范围无效' },
  INVALID_BUSINESS_DATE: { status: 400, message: '业务日期无效' },
  INVALID_DIRECTION: { status: 400, message: '收支方向无效' },
  INVALID_IDEMPOTENCY_KEY: { status: 400, message: '幂等键格式无效' },
  LEDGER_VERSION_CONFLICT: { status: 409, message: '账目已被更新，请重新读取当前版本后再操作' },
  NOT_FOUND: { status: 404, message: '账目不存在或不属于当前用户' },
};

export class LedgerProblem extends HttpException {
  constructor(readonly code: LedgerProblemCode) {
    const problem = PROBLEMS[code];
    super({ code, message: problem.message }, problem.status);
  }
}
