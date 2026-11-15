import { ApiClient } from '../../api/client';
import { BillFile, XLSX_TYPE } from './billFile';

export type ImportBatch = {
  id: string;
  version: number;
  state: 'preview_ready' | 'expired' | 'cancelled' | 'confirmed';
  expiresAt: string;
};

export const PREVIEW_PAGE_SIZE = 20;
export type PreviewFilter = 'all' | 'review';

export type ImportRow = {
  ordinal: number;
  kind: 'ready' | 'needs_confirmation' | 'invalid';
  source: { sheet: string; row: number };
  normalized: {
    merchant: string | null;
    status: string;
    occurredOn: string;
    amountMinor: string;
  } | null;
  sourceFields: Record<string, string> | null;
  sourceTime: string | null;
  problems: { code: string; field?: string }[];
  review?: {
    duplicate: {
      reason: 'in_file' | 'history';
      firstOrdinal: number | null;
    } | null;
    effective: { categoryId: string | null };
  };
};

export type Preview = ImportBatch & {
  state: 'preview_ready';
  duplicateDetection: 'complete' | 'unavailable';
  pagination: {
    page: number;
    limit: number;
    totalRows: number;
    reviewRows: number;
  };
  rows: ImportRow[];
};

type PreviewResponse =
  | Preview
  | (ImportBatch & { state: Exclude<ImportBatch['state'], 'preview_ready'> });

export function uploadBill(
  client: ApiClient,
  file: BillFile,
  key: string,
  signal: AbortSignal,
) {
  return client.post<ImportBatch>('/imports', undefined, {
    signal,
    rawBody: file.body,
    // The server allows up to 30 s each for receiving and parsing the file.
    timeoutMs: 70_000,
    headers: { 'Content-Type': XLSX_TYPE, 'Idempotency-Key': key },
  });
}

export function readPreview(
  client: ApiClient,
  batch: ImportBatch,
  page: number,
  filter: PreviewFilter,
  signal: AbortSignal,
) {
  return client.get<PreviewResponse>(
    `/imports/${batch.id}?version=${batch.version}&page=${page}&limit=${PREVIEW_PAGE_SIZE}&filter=${filter}`,
    { signal },
  );
}

export function cancelPreview(
  client: ApiClient,
  batch: ImportBatch,
  key: string,
  signal: AbortSignal,
) {
  return client.post<Pick<ImportBatch, 'id' | 'state' | 'version'>>(
    `/imports/${batch.id}/cancel`,
    { version: batch.version },
    {
      signal,
      headers: { 'Idempotency-Key': key },
    },
  );
}
