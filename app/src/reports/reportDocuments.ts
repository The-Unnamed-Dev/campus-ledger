import { NativeModules } from 'react-native';
import { ApiError, type ApiClient } from '../api/client';

export type ReportFormat = 'xlsx' | 'pdf';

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

/**
 * 报表按任意业务日区间导出：`from`/`to` 都是含端点的 YYYY-MM-DD。
 * 服务端负责校验区间合法性与长度上限（三年），并按区间长短自动切日/月分桶。
 */
export function reportRequest(from: string, to: string, format: ReportFormat) {
  return {
    path: `/reports/statistics?format=${format}&from=${from}&to=${to}`,
    name: `campus-ledger-report-${from}_${to}.${format}`,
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
