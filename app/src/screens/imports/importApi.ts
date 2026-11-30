import { ApiClient } from '../../api/client';
import type { Direction } from '../ledger/ledgerFormat';
import { BillFile, XLSX_TYPE } from './billFile';

export type ImportBatch = {
  id: string;
  version: number;
  state: 'preview_ready' | 'expired' | 'cancelled' | 'confirmed';
  expiresAt: string;
};

export const PREVIEW_PAGE_SIZE = 20;
export type PreviewFilter = 'review' | 'auto' | 'confirmed';

export type ImportDecision = 'include' | 'skip';
export type RowCorrections = {
  amount?: string;
  direction?: Direction;
  occurredOn?: string;
  merchant?: string | null;
  note?: string | null;
  categoryId?: string | null;
};

export type RowChoice = {
  decision: ImportDecision;
  corrections?: RowCorrections;
  duplicateOverride?: boolean;
  saveMerchantAlias?: boolean;
};

export type MerchantAliasReceipt = {
  outcome: 'created' | 'replaced' | 'unchanged';
  version: number;
};

export type ImportRow = {
  ordinal: number;
  kind: 'ready' | 'needs_confirmation' | 'invalid';
  source: { sheet: string; row: number };
  normalized: {
    merchant: string | null;
    status: string;
    occurredOn: string;
    amountMinor: string;
    transactionType?: string;
    direction?: Direction | null;
  } | null;
  sourceFields: Record<string, string> | null;
  sourceTime: string | null;
  problems: { code: string; field?: string }[];
  review?: {
    duplicate: {
      reason: 'in_file' | 'history';
      firstOrdinal: number | null;
    } | null;
    decision: ImportDecision;
    explicit: boolean;
    /** Who wrote the decision: 'auto' is the batch default pass (#94); rows decided before it read 'user'. */
    decisionSource?: 'auto' | 'user' | null;
    auto?: boolean;
    duplicateOverride: boolean;
    merchantAlias?: { merchant: string; version: number } | null;
    eligible: boolean;
    blockers: string[];
    effective: {
      amount: string | null;
      direction: Direction | null;
      occurredOn: string | null;
      merchant: string | null;
      note: string | null;
      categoryId: string | null;
    };
  };
};

export type Preview = ImportBatch & {
  state: 'preview_ready';
  duplicateDetection: 'complete' | 'unavailable';
  confirmationAvailable?: boolean;
  selection?: { count: number; income: string; expense: string };
  summary?: {
    total: number;
    stagingVersion?: number;
    review?: {
      include: number;
      skip: number;
      pendingInvalid: number;
      pendingConfirmation: number;
      pendingDuplicate: number;
      /** Decisions the batch default pass made, and the ones the user made (#94). */
      autoInclude?: number;
      userInclude?: number;
      /** Rows the default pass may still decide, and rows the user edited but never decided (#94). */
      pendingAuto?: number;
      pendingEdited?: number;
    };
  } | null;
  pagination: {
    page: number;
    limit: number;
    totalRows: number;
    reviewRows: number;
  };
  rows: ImportRow[];
};

export type PreviewResponse =
  | Preview
  | (ImportBatch & { state: Exclude<ImportBatch['state'], 'preview_ready'> });

export function readConfirmedCount(client: ApiClient, signal: AbortSignal) {
  return client.get<{ count: number }>('/imports/confirmed-count', { signal });
}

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
  batch: Pick<ImportBatch, 'id' | 'version'>,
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

export function updateImportRow(
  client: ApiClient,
  batch: Pick<ImportBatch, 'id' | 'version'>,
  row: Pick<ImportRow, 'ordinal' | 'source'>,
  choice: RowChoice,
  key: string,
  signal: AbortSignal,
) {
  return client.patch<{
    id: string;
    ordinal: number;
    version: number;
    merchantAlias?: MerchantAliasReceipt;
  }>(
    `/imports/${batch.id}/rows/${row.ordinal}`,
    { version: batch.version, source: row.source, ...choice },
    { signal, headers: { 'Idempotency-Key': key } },
  );
}

/**
 * #94: one decision for many rows — the ticked ones (`ordinals`), or a whole tab minus the ticks the user
 * removed (`scope` + `except`). `scope` defaults to the review list on the server.
 */
export type BulkDecisionScope = {
  decision: ImportDecision;
  scope?: PreviewFilter;
  ordinals?: number[];
  except?: number[];
};

export function bulkDecideRows(
  client: ApiClient,
  batch: Pick<ImportBatch, 'id' | 'version'>,
  scope: BulkDecisionScope,
  key: string,
  signal: AbortSignal,
) {
  return client.post<{
    id: string;
    version: number;
    applied: number;
    blocked: number;
  }>(
    `/imports/${batch.id}/rows/bulk-decide`,
    { version: batch.version, ...scope },
    { signal, headers: { 'Idempotency-Key': key } },
  );
}

export function applyDefaultDecisions(
  client: ApiClient,
  batch: Pick<ImportBatch, 'id' | 'version'>,
  key: string,
  signal: AbortSignal,
) {  return client.post<{ id: string; version: number; applied: number }>(
    `/imports/${batch.id}/apply-defaults`,
    { version: batch.version },
    { signal, headers: { 'Idempotency-Key': key } },
  );
}

export type ConfirmationRequest = {
  batchId: string;
  version: number;
  key: string;
};

export type ConfirmationReceipt = {
  id: string;
  version: number;
  entries: {
    ordinal: number;
    entryId: string;
    evidenceId: string;
    override: boolean;
  }[];
};

export function readConfirmationPage(
  client: ApiClient,
  batch: ImportBatch,
  offset: number,
  signal: AbortSignal,
) {
  return client.get<PreviewResponse & { nextOffset?: number | null }>(
    `/imports/${batch.id}?version=${batch.version}&offset=${offset}&limit=100`,
    { signal },
  );
}

export function confirmImport(
  client: ApiClient,
  request: ConfirmationRequest,
  signal: AbortSignal,
) {
  return client.post<ConfirmationReceipt>(
    `/imports/${request.batchId}/confirm`,
    { version: request.version },
    { signal, headers: { 'Idempotency-Key': request.key } },
  );
}
