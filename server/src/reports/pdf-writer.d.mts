export interface PdfLimits {
  pages?: number;
  fileBytes?: number;
}

export const PDF_LIMITS: Readonly<Required<PdfLimits>>;
export const TITLE: string;
export const CATEGORY_COLUMNS: readonly { label: string; width: number; align: 'left' | 'right' }[];
export const TREND_COLUMNS: readonly { label: string; width: number; align: 'left' | 'right' }[];

export class PdfLimitError extends Error {
  readonly code: 'REPORT_LIMIT_EXCEEDED';
}

export class PdfUnsupportedTextError extends Error {
  readonly code: 'REPORT_UNSUPPORTED_TEXT';
}

export function buildPdf(report: unknown, limits?: PdfLimits): Promise<Buffer>;
