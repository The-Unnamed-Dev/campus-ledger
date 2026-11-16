export interface XlsxLimits {
  excelRows?: number;
  categoryRows?: number;
  fileBytes?: number;
}

export const DEFAULT_LIMITS: Readonly<Required<XlsxLimits>>;
export const SUMMARY_ROWS: number;
export const SHEET_NAMES: readonly string[];

export class ReportFileLimitError extends Error {
  readonly code: 'REPORT_LIMIT_EXCEEDED';
}

export function buildXlsx(report: unknown, limits?: XlsxLimits): Buffer;
