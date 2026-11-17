import { NativeModules } from 'react-native';
import { ApiError, type ApiClient } from '../api/client';

export type ReportFormat = 'xlsx' | 'pdf';
export type ReportPeriod = 'month' | 'year';
export const FIRST_REPORT_YEAR = 1000;
export const LAST_REPORT_YEAR = 9999;

type NativeBlob = Pick<Blob, 'size'> & {
  data: { blobId: string; offset: number; size: number };
  close(): void;
};

type ReportDocuments = {
  begin(binding: string, expires: number): Promise<string>;
  stage(owner: string, filename: string, blob: NativeBlob['data']): Promise<string>;
  drop(id: string): Promise<void>;
  save(id: string): Promise<boolean>;
  share(id: string): Promise<void>;
  clear(): Promise<void>;
  sweep(): Promise<void>;
};

export function reportDocuments(): ReportDocuments {
  const documents: ReportDocuments | undefined = NativeModules.ReportDocuments;
  if (!documents) throw new ApiError('REPORT_UNAVAILABLE', '当前设备暂时无法导出报表');
  return documents;
}

export async function clearReportDocuments() {
  await (NativeModules.ReportDocuments as ReportDocuments | undefined)?.clear();
}

export async function sweepReportDocuments() {
  await (NativeModules.ReportDocuments as ReportDocuments | undefined)?.sweep();
}

export function reportRequest(period: ReportPeriod, year: number, month: number, format: ReportFormat) {
  const query = `format=${format}&period=${period}&year=${year}`;
  return {
    path: `/reports/statistics?${query}${period === 'month' ? `&month=${month}` : ''}`,
    name: `campus-ledger-report-${year}${period === 'month' ? `-${String(month).padStart(2, '0')}` : ''}.${format}`,
    mime: format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    maxBytes: 2 * 1024 * 1024,
  };
}

export async function stageReport(
  client: ApiClient,
  request: ReturnType<typeof reportRequest>,
  owner: string,
  signal: AbortSignal,
) {
  const blob = await client.getFile(request.path, request, { signal, timeoutMs: 50000 }) as Blob & NativeBlob;
  try {
    if (signal.aborted) throw new ApiError('ABORTED', '下载已取消');
    const { blobId, offset, size } = blob.data;
    return await reportDocuments().stage(owner, request.name, { blobId, offset, size });
  } finally {
    blob.close?.();
  }
}
