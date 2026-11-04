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
  | typeof ErrorCode.INVALID_AMOUNT
  | typeof ErrorCode.INVALID_BUSINESS_DATE
  | typeof ErrorCode.INVALID_DIRECTION;

const PROBLEMS: Record<LedgerProblemCode, { status: number; message: string }> = {
  CATEGORY_UNAVAILABLE: { status: 400, message: 'category unavailable' },
  IDEMPOTENCY_CONFLICT: { status: 409, message: 'idempotency conflict' },
  REQUEST_IN_PROGRESS: { status: 409, message: 'request in progress' },
  IDEMPOTENCY_RESULT_UNAVAILABLE: { status: 409, message: 'idempotency result unavailable' },
  LEDGER_TEMPORARILY_UNAVAILABLE: { status: 503, message: 'ledger temporarily unavailable' },
  LEDGER_RESULT_UNKNOWN: { status: 503, message: 'ledger result unknown; retry with the same key' },
  INVALID_REQUEST: { status: 400, message: 'invalid request' },
  INVALID_AMOUNT: { status: 400, message: 'invalid amount' },
  INVALID_BUSINESS_DATE: { status: 400, message: 'invalid business date' },
  INVALID_DIRECTION: { status: 400, message: 'invalid direction' },
  INVALID_IDEMPOTENCY_KEY: { status: 400, message: 'invalid idempotency key' },
};

export class LedgerProblem extends HttpException {
  constructor(readonly code: LedgerProblemCode) {
    const problem = PROBLEMS[code];
    super({ code, message: problem.message }, problem.status);
  }
}
