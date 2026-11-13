import { act, renderHook } from '@testing-library/react-native';
import { ApiClient, ApiError } from '../src/api/client';
import { requestId } from '../src/auth/operations';
import { SessionManager } from '../src/auth/session';
import { BillFile, pickBill, XLSX_TYPE } from '../src/screens/imports/billFile';
import { useImportPreview } from '../src/screens/imports/useImportPreview';

jest.mock('../src/auth/operations', () => ({ requestId: jest.fn() }));
jest.mock('../src/screens/imports/billFile', () => ({
  pickBill: jest.fn(),
  XLSX_TYPE:
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}));

const pick = jest.mocked(pickBill);
const key = 'a'.repeat(48);
const batch = {
  id: 'b'.repeat(32),
  version: 1,
  state: 'preview_ready',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};
const page = {
  ...batch,
  rows: [],
  pagination: { page: 1, limit: 20, totalRows: 0, reviewRows: 0 },
  duplicateDetection: 'complete',
  summary: null,
};
const token = 'test-token';

function file(name = '微信账单.xlsx'): BillFile {
  return { name, body: { close: jest.fn() } as unknown as BillFile['body'] };
}

function response(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ data }) } as Response;
}

async function setup() {
  const http = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const session = new AbortController();
  const manager = new SessionManager('https://api.example.com', {
    read: async () => ({ revocations: [], changes: [] }),
    write: async () => undefined,
  });
  jest.spyOn(manager, 'scope').mockReturnValue({
    client: new ApiClient({
      baseUrl: 'https://api.example.com',
      tokenProvider: () => token,
      fetchImpl: http,
      onUnauthorized: () => session.abort(),
    }),
    current: () => !session.signal.aborted,
    signal: session.signal,
    token,
  });
  const view = await renderHook(() => useImportPreview(manager));
  return { view, http, session, manager };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(requestId).mockReturnValue(key);
});

it('uploads the selected bytes and reads the same batch and version', async () => {
  const chosen = file();
  pick.mockResolvedValue(chosen);
  const { view, http } = await setup();
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page));

  await act(() => view.result.current.choose());

  const [url, upload] = http.mock.calls[0];
  expect(url).toBe('https://api.example.com/imports');
  expect(upload?.method).toBe('POST');
  expect(upload?.body).toBe(chosen.body);
  const headers = new Headers(upload?.headers);
  expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
  expect(headers.get('Content-Type')).toBe(XLSX_TYPE);
  expect(headers.get('Idempotency-Key')).toBe(key);
  expect(http.mock.calls[1][0]).toContain(
    `/imports/${batch.id}?version=1&page=1&limit=20&filter=all`,
  );
  expect(view.result.current.state).toMatchObject({
    stage: 'preview',
    name: chosen.name,
  });
  expect(chosen.body.close).toHaveBeenCalledTimes(1);
});

it('treats picker cancellation as silent and reports a file read failure without uploading', async () => {
  const { view, http } = await setup();
  pick
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce({ code: 'BILL_UNREADABLE' });
  await act(() => view.result.current.choose());
  expect(view.result.current.state).toEqual({ stage: 'select' });
  await act(() => view.result.current.choose());
  expect(view.result.current.state.message).toContain('无法读取所选文件');
  expect(http).not.toHaveBeenCalled();
});

it('retries a failed upload explicitly with the same bytes and key', async () => {
  const chosen = file();
  pick.mockResolvedValue(chosen);
  const { view, http } = await setup();
  http
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page));

  await act(() => view.result.current.choose());
  expect(view.result.current.state.retry).toBe('upload');
  expect(http).toHaveBeenCalledTimes(1);
  expect(chosen.body.close).not.toHaveBeenCalled();
  await act(() => view.result.current.retry());

  const first = http.mock.calls[0][1];
  const second = http.mock.calls[1][1];
  expect(first?.body).toBe(second?.body);
  expect(new Headers(first?.headers).get('Idempotency-Key')).toBe(
    new Headers(second?.headers).get('Idempotency-Key'),
  );
  expect(requestId).toHaveBeenCalledTimes(1);
  expect(view.result.current.state.stage).toBe('preview');
});

it('discards the picker result after the account scope ends', async () => {
  const { view, http, session } = await setup();
  const chosen = file();
  let resolve!: (value: BillFile) => void;
  pick.mockReturnValue(
    new Promise(done => {
      resolve = done;
    }),
  );
  let pending: Promise<void> | undefined;
  await act(() => {
    pending = view.result.current.choose();
  });
  await act(() => session.abort());
  await act(async () => {
    resolve(chosen);
    await pending;
  });
  expect(view.result.current.state).toEqual({ stage: 'select' });
  expect(http).not.toHaveBeenCalled();
  expect(chosen.body.close).toHaveBeenCalledTimes(1);
});

it('cancels an in-flight upload and keeps the next selection when the old response arrives', async () => {
  const { view, http } = await setup();
  const original = file('第一份.xlsx');
  const next = file('第二份.xlsx');
  let resolve!: (value: Response) => void;
  http
    .mockReturnValueOnce(
      new Promise(done => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page));
  pick.mockResolvedValueOnce(original).mockResolvedValueOnce(next);
  let pending: Promise<void> | undefined;
  await act(async () => {
    pending = view.result.current.choose();
    await Promise.resolve();
  });
  await act(() => view.result.current.cancel());
  await act(() => view.result.current.choose());
  await act(async () => {
    resolve(response(batch));
    await pending;
  });
  expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(view.result.current.state).toMatchObject({
    stage: 'preview',
    name: next.name,
  });
  expect(original.body.close).toHaveBeenCalledTimes(1);
});

it('discards an expired preview and lets the user choose again', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response({ ...batch, state: 'expired', rows: [] }));
  await act(() => view.result.current.choose());
  expect(view.result.current.state).toEqual({
    stage: 'select',
    message: '预览已过期，请重新选择微信账单',
  });
});

it('reports the unavailable session without opening the picker', async () => {
  const { view, manager } = await setup();
  jest.mocked(manager.scope).mockImplementation(() => {
    throw new ApiError('SESSION_UNCONFIRMED', 'blocked');
  });
  await act(() => view.result.current.choose());
  expect(view.result.current.state.message).toBe('请先确认登录状态');
  expect(pick).not.toHaveBeenCalled();
});

it('replaces the visible page and starts a batch-wide review filter at page one', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(
      response({
        ...page,
        rows: [{ ordinal: 0 }],
        pagination: { ...page.pagination, totalRows: 24, reviewRows: 2 },
      }),
    )
    .mockResolvedValueOnce(
      response({
        ...page,
        rows: [{ ordinal: 20 }],
        pagination: {
          ...page.pagination,
          page: 2,
          totalRows: 24,
          reviewRows: 2,
        },
      }),
    )
    .mockResolvedValueOnce(
      response({
        ...page,
        rows: [{ ordinal: 21 }, { ordinal: 23 }],
        pagination: { ...page.pagination, totalRows: 2, reviewRows: 2 },
      }),
    );
  await act(() => view.result.current.choose());
  await act(() => view.result.current.goToPage(2));
  expect(http.mock.calls[2][0]).toContain(
    'version=1&page=2&limit=20&filter=all',
  );
  expect(
    view.result.current.state.preview?.rows.map(row => row.ordinal),
  ).toEqual([20]);
  await act(() => view.result.current.setFilter('review'));
  expect(http.mock.calls[3][0]).toContain(
    'version=1&page=1&limit=20&filter=review',
  );
  expect(view.result.current.filter).toBe('review');
  expect(
    view.result.current.state.preview?.rows.map(row => row.ordinal),
  ).toEqual([21, 23]);
  expect(view.result.current.state.preview?.pagination).toMatchObject({
    page: 1,
    totalRows: 2,
  });
});

it('retries a cancel of unknown outcome with the original cancel key and version', async () => {
  const { view, http } = await setup();
  const cancelKey = 'c'.repeat(48);
  jest
    .mocked(requestId)
    .mockReturnValueOnce(key)
    .mockReturnValueOnce(cancelKey);
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValueOnce(
      response({ id: batch.id, version: 2, state: 'cancelled' }),
    );
  await act(() => view.result.current.choose());
  await act(() => view.result.current.cancel());
  expect(view.result.current.state.preview).toBeUndefined();
  expect(view.result.current.state.retry).toBe('cancel');
  await act(() => view.result.current.retry());
  for (const [url, request] of http.mock.calls.slice(2)) {
    expect(url).toContain(`/imports/${batch.id}/cancel`);
    expect(JSON.parse(String(request?.body))).toEqual({ version: 1 });
    expect(new Headers(request?.headers).get('Idempotency-Key')).toBe(
      cancelKey,
    );
  }
  expect(view.result.current.state).toEqual({ stage: 'select' });
});

it('stops an upload at the upload deadline and offers an explicit retry', async () => {
  jest.useFakeTimers();
  try {
    const { view, http } = await setup();
    const chosen = file();
    pick.mockResolvedValue(chosen);
    http.mockReturnValue(new Promise(() => undefined));
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = view.result.current.choose();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(70_000);
      await pending;
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(view.result.current.state.retry).toBe('upload');
    expect(chosen.body.close).not.toHaveBeenCalled();
    await view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it('clears the pending file on an HTTP 401 and does not request a preview', async () => {
  const { view, http, session } = await setup();
  const chosen = file();
  pick.mockResolvedValue(chosen);
  http.mockResolvedValue({
    ok: false,
    status: 401,
    text: async () =>
      JSON.stringify({
        error: { code: 'AUTHENTICATION_FAILED', message: '会话失效' },
      }),
  } as Response);
  await act(() => view.result.current.choose());
  expect(session.signal.aborted).toBe(true);
  expect(view.result.current.state).toEqual({ stage: 'select' });
  expect(http).toHaveBeenCalledTimes(1);
  expect(chosen.body.close).toHaveBeenCalledTimes(1);
});
