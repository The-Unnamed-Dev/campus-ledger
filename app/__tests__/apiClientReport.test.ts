import { ApiClient } from '../src/api/client';
import { reportRequest } from '../src/reports/reportDocuments';

const pdf = reportRequest('2025-01-01', '2025-12-31', 'pdf');
const xlsx = reportRequest('2024-02-01', '2024-02-29', 'xlsx');

function response(report: typeof pdf, options: { headers?: Record<string, string>; size?: number; status?: number } = {}) {
  const status = options.status ?? 200;
  const blob = { size: options.size ?? 24, type: report.mime, close: jest.fn() };
  return {
    blob,
    result: {
      ok: status < 300, status,
      blob: jest.fn(async () => blob),
      json: jest.fn(async () => ({ data: 'json still works' })),
      text: jest.fn(async () => JSON.stringify({ error: { code: 'AUTHENTICATION_FAILED', message: 'session expired' } })),
      headers: new Headers({
        'Content-Type': report.mime,
        'Content-Length': '24',
        'Content-Disposition': `attachment; filename="${report.name}"`,
        ...options.headers,
      }),
    },
  };
}

function clientFor(fetchImpl: jest.Mock, onUnauthorized?: () => void) {
  return new ApiClient({
    baseUrl: 'https://api.example.com',
    tokenProvider: () => 'example-token',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    onUnauthorized,
  });
}

test.each([pdf, xlsx])('验证二进制响应及会话请求 $name', async report => {
  const { blob, result } = response(report);
  const fetchImpl = jest.fn().mockResolvedValue(result);
  const client = clientFor(fetchImpl);
  await expect(client.getFile(report.path, report)).resolves.toBe(blob);
  const [url, init] = fetchImpl.mock.calls[0];
  expect(url).toBe(`https://api.example.com${report.path}`);
  expect(init.headers.get('Authorization')).toBe('Bearer example-token');
  expect(init.headers.get('Accept')).toBe(report.mime);
  expect(init.headers.get('Cache-Control')).toBe('no-store');
  expect(result.json).not.toHaveBeenCalled();
  await expect(client.get('/ledger/entries')).resolves.toBe('json still works');
});

test('按起止日期构造请求，文件名带区间', () => {
  expect(xlsx.path).toBe('/reports/statistics?format=xlsx&from=2024-02-01&to=2024-02-29');
  expect(xlsx.name).toBe('campus-ledger-report-2024-02-01_2024-02-29.xlsx');
  expect(pdf.path).toBe('/reports/statistics?format=pdf&from=2025-01-01&to=2025-12-31');
  expect(pdf.name).toBe('campus-ledger-report-2025-01-01_2025-12-31.pdf');
});

const invalidHeaders: Record<string, string>[] = [
  { 'Content-Type': 'text/html' },
  { 'Content-Length': '' },
  { 'Content-Length': '2097153' },
  { 'Content-Disposition': 'attachment; filename="../campus-ledger-report-2025.pdf"' },
  { 'Content-Disposition': 'attachment; filename="campus-ledger-report-2024.pdf"' },
];
test.each(invalidHeaders)('拒绝错误文件头 %j', async headers => {
  const { result } = response(pdf, { headers });
  const client = clientFor(jest.fn().mockResolvedValue(result));
  await expect(client.getFile(pdf.path, pdf)).rejects.toMatchObject({ code: 'INVALID_FILE' });
  expect(result.blob).not.toHaveBeenCalled();
});

test('响应截断时释放 Blob', async () => {
  const { result, blob } = response(pdf, { size: 23 });
  const client = clientFor(jest.fn().mockResolvedValue(result));
  await expect(client.getFile(pdf.path, pdf)).rejects.toMatchObject({ code: 'INVALID_FILE' });
  expect(blob.close).toHaveBeenCalledTimes(1);
});

test('401 经过既有会话处理，无二进制文件', async () => {
  const { result } = response(pdf, { status: 401 });
  const unauthorized = jest.fn();
  const client = clientFor(jest.fn().mockResolvedValue(result), unauthorized);
  await expect(client.getFile(pdf.path, pdf)).rejects.toMatchObject({ status: 401 });
  expect(unauthorized).toHaveBeenCalledTimes(1);
  expect(result.blob).not.toHaveBeenCalled();
});

test.each(['ABORTED', 'TIMEOUT'])('取消或超时 %s 后关闭迟到的响应体', async code => {
  jest.useFakeTimers();
  try {
    const { result, blob } = response(pdf);
    let finish!: (value: typeof blob) => void;
    const pending = new Promise<typeof blob>(resolve => { finish = resolve; });
    result.blob.mockReturnValue(pending);
    const controller = new AbortController();
    const client = clientFor(jest.fn().mockResolvedValue(result));
    const request = client.getFile(pdf.path, pdf, { signal: controller.signal, timeoutMs: 50 }).catch(error => error);
    await jest.advanceTimersByTimeAsync(0);
    expect(result.blob).toHaveBeenCalledTimes(1);
    if (code === 'ABORTED') controller.abort();
    else await jest.advanceTimersByTimeAsync(51);
    expect(await request).toMatchObject({ code });
    finish(blob);
    await jest.advanceTimersByTimeAsync(0);
    expect(blob.close).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
