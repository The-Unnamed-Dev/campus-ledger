import { act, renderHook, waitFor } from '@testing-library/react-native';
import * as Keychain from 'react-native-keychain';
import { ApiClient, ApiError } from '../src/api/client';
import { requestId } from '../src/auth/operations';
import { SessionManager } from '../src/auth/session';
import { BillFile, pickBill, XLSX_TYPE } from '../src/screens/imports/billFile';
import type { ImportRow } from '../src/screens/imports/importApi';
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
const reviewRow: ImportRow = {
  ordinal: 2,
  kind: 'needs_confirmation',
  source: { sheet: '微信明细', row: 7 },
  normalized: null,
  sourceFields: null,
  sourceTime: null,
  problems: [],
  review: {
    decision: 'skip',
    explicit: false,
    duplicate: { reason: 'history', firstOrdinal: null },
    duplicateOverride: false,
    eligible: false,
    blockers: ['DIRECTION_REQUIRED', 'DUPLICATE_NOT_OVERRIDDEN'],
    effective: {
      amount: '12.30',
      direction: null,
      occurredOn: '2026-11-12',
      merchant: null,
      note: null,
      categoryId: null,
    },
  },
};

function file(name = '微信账单.xlsx'): BillFile {
  return { name, body: { close: jest.fn() } as unknown as BillFile['body'] };
}

function response(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ data }) } as Response;
}

async function setup(userId?: string) {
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
  const view = await renderHook(() => useImportPreview(manager, userId));
  return { view, http, session, manager };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(requestId).mockReturnValue(key);
});

it('recovers an unknown alias save for the original account and reports the service receipt', async () => {
  const storage = new Map<string, Keychain.UserCredentials>();
  jest
    .mocked(Keychain.getGenericPassword)
    .mockImplementation(
      async options => storage.get(options?.service ?? '') ?? false,
    );
  jest
    .mocked(Keychain.setGenericPassword)
    .mockImplementation(async (username, password, options) => {
      const service = options?.service ?? '';
      const value = {
        service,
        username,
        password,
        storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
      };
      storage.set(service, value);
      return value;
    });
  jest
    .mocked(Keychain.resetGenericPassword)
    .mockImplementation(async options =>
      storage.delete(options?.service ?? ''),
    );
  const first = await setup('owner');
  await waitFor(() =>
    expect(first.view.result.current.aliasStorage).toBe('ready'),
  );
  pick.mockResolvedValue(file());
  const reviewPage = { ...page, rows: [reviewRow] };
  first.http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(reviewPage))
    .mockRejectedValueOnce(new Error('offline'));
  await act(() => first.view.result.current.choose());
  await act(() =>
    first.view.result.current.saveRow(
      first.view.result.current.state.preview!.rows[0],
      {
        decision: 'include',
        duplicateOverride: true,
        corrections: { merchant: '学校食堂', direction: 'expense' },
        saveMerchantAlias: true,
      },
    ),
  );
  await first.view.unmount();
  const other = await setup('other');
  await waitFor(() =>
    expect(other.view.result.current.aliasStorage).toBe('ready'),
  );
  expect(other.view.result.current.state.retry).toBeUndefined();
  await other.view.unmount();
  const restored = await setup('owner');
  await waitFor(() =>
    expect(restored.view.result.current.state.retry).toBe('row'),
  );
  restored.http
    .mockResolvedValueOnce(
      response({
        id: batch.id,
        ordinal: reviewRow.ordinal,
        version: 2,
        merchantAlias: { outcome: 'created', version: 1 },
      }),
    )
    .mockResolvedValueOnce(response({ ...reviewPage, version: 2 }));
  await act(() => restored.view.result.current.retry());
  expect(restored.view.result.current.state).toMatchObject({
    stage: 'preview',
    aliasNotice: '已保存个人别名',
  });
  const [oldUrl, oldOptions] = first.http.mock.calls[2];
  const [newUrl, newOptions] = restored.http.mock.calls[0];
  expect(newUrl).toBe(oldUrl);
  expect(newOptions?.body).toBe(oldOptions?.body);
  expect(new Headers(newOptions?.headers).get('Idempotency-Key')).toBe(key);
  expect(storage.size).toBe(0);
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
    `/imports/${batch.id}?version=1&page=1&limit=20&filter=auto`,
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

it('上传后默认显示自动页，可以翻页并切到待核对', async () => {
  const { view, http } = await setup();
  let resolveReview!: (value: Response) => void;
  const reviewRead = new Promise<Response>(resolve => {
    resolveReview = resolve;
  });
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
    .mockReturnValueOnce(reviewRead);

  await act(() => view.result.current.choose());
  expect(http.mock.calls[1][0]).toContain(
    'version=1&page=1&limit=20&filter=auto',
  );
  expect(view.result.current.filter).toBe('auto');
  expect(
    view.result.current.state.preview?.rows.map(row => row.ordinal),
  ).toEqual([0]);

  await act(() => view.result.current.goToPage(2));
  expect(http.mock.calls[2][0]).toContain(
    'version=1&page=2&limit=20&filter=auto',
  );
  expect(
    view.result.current.state.preview?.rows.map(row => row.ordinal),
  ).toEqual([20]);
  expect(view.result.current.state.preview?.pagination).toMatchObject({
    page: 2,
    totalRows: 24,
  });

  let switching: Promise<void> | undefined;
  await act(async () => {
    switching = view.result.current.setFilter('review');
  });
  expect(http.mock.calls[3][0]).toContain(
    'version=1&page=1&limit=20&filter=review',
  );
  expect(view.result.current).toMatchObject({ busy: true, pageLoading: true, filter: 'auto' });
  await act(async () => {
    resolveReview(response({
      ...page,
      rows: [{ ordinal: 21 }, { ordinal: 23 }],
      pagination: { ...page.pagination, totalRows: 2, reviewRows: 2 },
    }));
    await switching;
  });
  expect(view.result.current.pageLoading).toBe(false);
  expect(view.result.current.filter).toBe('review');
  expect(
    view.result.current.state.preview?.rows.map(row => row.ordinal),
  ).toEqual([21, 23]);
});

it('applies the batch default pass and reloads the version it returns', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  const review = {
    include: 48,
    skip: 0,
    pendingInvalid: 0,
    pendingConfirmation: 1,
    pendingDuplicate: 1,
    autoInclude: 0,
    userInclude: 0,
  };
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response({ ...page, summary: { total: 50, review } }))
    .mockResolvedValueOnce(response({ id: batch.id, version: 2, applied: 48 }))
    .mockResolvedValueOnce(
      response({
        ...page,
        version: 2,
        summary: { total: 50, review: { ...review, autoInclude: 48 } },
      }),
    );
  await act(() => view.result.current.choose());
  await act(() => view.result.current.applyDefaults());
  const [url, request] = http.mock.calls[2];
  expect(url).toBe(
    `https://api.example.com/imports/${batch.id}/apply-defaults`,
  );
  expect(request?.method).toBe('POST');
  expect(JSON.parse(String(request?.body))).toEqual({ version: 1 });
  expect(new Headers(request?.headers).get('Idempotency-Key')).toBe(key);
  expect(http.mock.calls[3][0]).toContain('version=2&page=1');
  expect(view.result.current.state.preview?.summary?.review).toMatchObject({
    autoInclude: 48,
    pendingDuplicate: 1,
  });
});

it('skips the whole review list in one request and reloads the new version', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(response({ id: batch.id, version: 2, applied: 106, blocked: 0 }))
    .mockResolvedValueOnce(response({ ...page, version: 2 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.decideMany('skip', { scope: 'review' }));
  const [url, request] = http.mock.calls[2];
  expect(url).toBe(
    `https://api.example.com/imports/${batch.id}/rows/bulk-decide`,
  );
  expect(request?.method).toBe('POST');
  // 只给 scope、不给 ordinals 表示“整个页签”，服务端按该范围处理。
  expect(JSON.parse(String(request?.body))).toEqual({
    version: 1,
    decision: 'skip',
    scope: 'review',
  });
  expect(new Headers(request?.headers).get('Idempotency-Key')).toBe(key);
  expect(http.mock.calls[3][0]).toContain('version=2&page=1');
  expect(view.result.current.state.preview?.version).toBe(2);
});

it('sends only the ticked ordinals when the user picked rows', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(response({ id: batch.id, version: 2, applied: 2, blocked: 0 }))
    .mockResolvedValueOnce(response({ ...page, version: 2 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.decideMany('skip', { ordinals: [19, 21] }));
  expect(JSON.parse(String(http.mock.calls[2][1]?.body))).toEqual({
    version: 1,
    decision: 'skip',
    ordinals: [19, 21],
  });
});

it('批量确认为勾选的行写入 include，并回报被阻断的行数', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(response({ id: batch.id, version: 2, applied: 2, blocked: 1 }))
    .mockResolvedValueOnce(response({ ...page, version: 2 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.decideMany('include', { ordinals: [19, 21, 23] }));
  expect(JSON.parse(String(http.mock.calls[2][1]?.body))).toEqual({
    version: 1,
    decision: 'include',
    ordinals: [19, 21, 23],
  });
  expect(view.result.current.state.preview?.version).toBe(2);
});

it('sends the cancelled ticks as an exclusion when select-all is on', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(response({ id: batch.id, version: 2, applied: 104, blocked: 0 }))
    .mockResolvedValueOnce(response({ ...page, version: 2 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.decideMany('skip', { scope: 'confirmed', except: [19, 21] }));
  expect(JSON.parse(String(http.mock.calls[2][1]?.body))).toEqual({
    version: 1,
    decision: 'skip',
    scope: 'confirmed',
    except: [19, 21],
  });
});

it('keeps the preview when the default pass response cannot be trusted', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(response({ id: batch.id, version: 9, applied: -1 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.applyDefaults());
  expect(view.result.current.state.preview?.version).toBe(1);
  expect(view.result.current.state.message).toBeTruthy();
  expect(http).toHaveBeenCalledTimes(3);
});

it('reloads the latest version instead of retrying a default pass after a conflict', async () => {
  const { view, http } = await setup();
  pick.mockResolvedValue(file());
  const conflict = {
    ok: false,
    status: 409,
    text: async () =>
      JSON.stringify({
        error: {
          code: 'IMPORT_VERSION_CONFLICT',
          message: 'changed',
          details: { currentVersion: 5 },
        },
      }),
  } as Response;
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(page))
    .mockResolvedValueOnce(conflict)
    .mockResolvedValueOnce(conflict)
    .mockResolvedValueOnce(response({ ...page, version: 5 }));
  await act(() => view.result.current.choose());
  await act(() => view.result.current.applyDefaults());
  expect(
    http.mock.calls.map(([url, options]) => [
      options?.method,
      String(url).match(/version=(\d+)/)?.[1],
    ]),
  ).toEqual([
    ['POST', undefined],
    ['GET', '1'],
    ['POST', undefined],
    ['GET', '1'],
    ['GET', '5'],
  ]);
  expect(
    http.mock.calls.filter(([, options]) => options?.method === 'POST'),
  ).toHaveLength(2);
  expect(view.result.current.state.preview?.version).toBe(5);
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

it('replays an unknown row update with the original locator, corrections, version and key', async () => {
  const { view, http } = await setup();
  const rowKey = 'r'.repeat(48);
  jest.mocked(requestId).mockReturnValueOnce(key).mockReturnValueOnce(rowKey);
  pick.mockResolvedValue(file());
  const reviewPage = { ...page, rows: [reviewRow] };
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(reviewPage))
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValueOnce(
      response({ id: batch.id, ordinal: reviewRow.ordinal, version: 2 }),
    )
    .mockResolvedValueOnce(response({ ...reviewPage, version: 2 }));
  await act(() => view.result.current.choose());
  const row = view.result.current.state.preview!.rows[0];
  const choice = {
    decision: 'include',
    duplicateOverride: true,
    corrections: { direction: 'expense' },
  } as const;
  await act(() => view.result.current.saveRow(row, choice));
  expect(view.result.current.state.retry).toBe('row');
  await act(() => view.result.current.saveRow(row, { decision: 'skip' }));
  await act(() => view.result.current.cancel());
  expect(http).toHaveBeenCalledTimes(3);
  await act(() => view.result.current.retry());
  for (const [url, request] of http.mock.calls.slice(2, 4)) {
    expect(url).toContain(`/imports/${batch.id}/rows/2`);
    expect(request?.method).toBe('PATCH');
    expect(JSON.parse(String(request?.body))).toEqual({
      ...choice,
      version: 1,
      source: reviewRow.source,
    });
    expect(new Headers(request?.headers).get('Idempotency-Key')).toBe(rowKey);
  }
  expect(http.mock.calls[4][0]).toContain('version=2&page=1');
  expect(view.result.current.state.preview?.version).toBe(2);
});

it('retries only the preview read after the row update is acknowledged', async () => {
  const { view, http } = await setup();
  const reviewPage = { ...page, rows: [reviewRow] };
  pick.mockResolvedValue(file());
  http
    .mockResolvedValueOnce(response(batch))
    .mockResolvedValueOnce(response(reviewPage))
    .mockResolvedValueOnce(
      response({ id: batch.id, ordinal: reviewRow.ordinal, version: 2 }),
    )
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValueOnce(response({ ...reviewPage, version: 2 }));
  await act(() => view.result.current.choose());
  await act(() =>
    view.result.current.saveRow(view.result.current.state.preview!.rows[0], {
      decision: 'skip',
    }),
  );
  expect(view.result.current.state).toMatchObject({
    stage: 'preview',
    retry: 'read',
  });
  await act(() => view.result.current.retry());
  expect(
    http.mock.calls.filter(([, request]) => request?.method === 'PATCH'),
  ).toHaveLength(1);
  expect(http.mock.calls[4][0]).toContain('version=2&page=1');
  expect(view.result.current.state.preview?.version).toBe(2);
});

it('opens the latest preview after a version conflict without replaying a write', async () => {
  const { view, http } = await setup();
  http
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({
          error: {
            code: 'IMPORT_VERSION_CONFLICT',
            message: 'changed',
            details: { currentVersion: 4 },
          },
        }),
    } as Response)
    .mockResolvedValueOnce(response({ ...page, version: 4 }));
  await act(() =>
    view.result.current.refresh({ batchId: batch.id, version: 1 }),
  );
  expect(
    http.mock.calls.map(([url]) => String(url).match(/version=(\d+)/)?.[1]),
  ).toEqual(['1', '4']);
  expect(
    http.mock.calls.every(([, options]) => options?.method === 'GET'),
  ).toBe(true);
  expect(view.result.current.state.preview?.version).toBe(4);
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
