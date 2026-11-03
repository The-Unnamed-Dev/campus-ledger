export type LedgerValueErrorCode = 'INVALID_AMOUNT' | 'INVALID_BUSINESS_DATE';

export class LedgerValueError extends Error {
  constructor(readonly code: LedgerValueErrorCode) {
    super(code);
    this.name = 'LedgerValueError';
  }
}
