export interface ImportSource {
  readonly sheet: string;
  readonly row: number;
}

export interface ParsedTransaction {
  readonly occurredAt: string;
  readonly occurredOn: string;
  readonly direction: 'income' | 'expense' | null;
  readonly amountMinor: string;
  readonly refundAmountMinor: string | null;
  readonly transactionType: string;
  readonly status: string;
  readonly merchant: string | null;
  readonly product: string | null;
  readonly remark: string | null;
  readonly note: string | null;
  readonly paymentMethod: string | null;
  readonly transactionId: string;
  readonly merchantOrderId: string | null;
}

export interface ImportRowProblem {
  readonly code: string;
  readonly field?: string;
  readonly cell?: string;
}

export interface ParsedImportRow {
  readonly kind: 'ready' | 'needs_confirmation' | 'invalid';
  readonly source: ImportSource;
  /** Excel cell text after one Xstring decode; numeric XML values stay exact. Never log this object. */
  readonly raw: Readonly<Record<string, string>>;
  readonly normalized: ParsedTransaction | null;
  /** Validated time for an otherwise invalid row; never implies the row is valid. */
  readonly sourceTime: string | null;
  readonly problems: readonly ImportRowProblem[];
}

export interface WechatParseResult {
  readonly format: 'wechat-detail-v1';
  readonly table: { readonly sheet: string; readonly headerRow: number };
  readonly sourceColumns: Readonly<Record<string, string>>;
  readonly rows: readonly ParsedImportRow[];
  readonly summary: { readonly total: number; readonly ready: number; readonly needsConfirmation: number; readonly invalid: number };
}

export const IMPORT_FAILURE_CODES = [
  'INVALID_FILE', 'UNSUPPORTED_FORMAT', 'AMBIGUOUS_TABLE', 'UNSAFE_WORKBOOK',
  'RESOURCE_LIMIT', 'PARSER_BUSY', 'PARSER_TIMEOUT', 'PARSER_CANCELLED', 'WORKER_FAILED',
] as const;
export type ImportFailureCode = typeof IMPORT_FAILURE_CODES[number];

export class ImportParseError extends Error {
  constructor(readonly code: ImportFailureCode) {
    super(code);
    this.name = 'ImportParseError';
  }
}
