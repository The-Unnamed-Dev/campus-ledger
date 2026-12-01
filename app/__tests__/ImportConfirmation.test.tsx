import { act, renderHook, waitFor } from '@testing-library/react-native';
import * as Keychain from 'react-native-keychain';
import { ApiClient } from '../src/api/client';
import { requestId } from '../src/auth/operations';
import { SessionManager } from '../src/auth/session';
import type { ImportRow, Preview } from '../src/screens/imports/importApi';
import { useImportConfirmation } from '../src/screens/imports/useImportConfirmation';

jest.mock('../src/auth/operations', () => ({ requestId: jest.fn() }));

const key = 'k'.repeat(48);
const batchId = 'b'.repeat(32);
const row: ImportRow = {
  ordinal: 0,
  kind: 'ready',
  source: { sheet: '明细', row: 6 },
  normalized: null,
  sourceFields: null,
  sourceTime: null,
  problems: [],
  review: {
    duplicate: null,
    duplicateOverride: false,
    decision: 'include',
    explicit: true,
    eligible: true,
    blockers: [],
    effective: {
      amount: '0.10',
      direction: 'income',
      occurredOn: '2026-11-15',
      merchant: null,
      note: null,
      categoryId: null,
    },
  },
};
const preview: Preview = {
  id: batchId,
  version: 5,
  state: 'preview_ready',
  expiresAt: '2099-01-01T00:00:00.000Z',
  confirmationAvailable: true,
  duplicateDetection: 'complete',
  summary: { total: 2 },
  pagination: { page: 1, limit: 20, totalRows: 2, reviewRows: 0 },
  rows: [],
};
const second = {
  ...row,
  ordinal: 1,
  review: {
    ...row.review!,
    effective: { ...row.review!.effective, amount: '0.20', occurredOn: '2026-11-13' },
  },
};
const sample = { ...preview, rows: [row, second], nextOffset: null };
const receipt = {
  id: batchId,
  version: 6,
  entries: [0, 1].map(ordinal => ({
    ordinal,
    entryId: String(ordinal).repeat(32),
    evidenceId: String(ordinal + 2).repeat(32),
    override: false,
  })),
};

function success(data: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ data }) } as Response;
}
function conflict(code: string): Response {
  return {
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ error: { code, message: 'conflict' } }),
  } as Response;
}
function session(userId: string) {
  const fetchImpl = jest.fn<
    ReturnType<typeof fetch>,
    Parameters<typeof fetch>
  >();
  const manager = new SessionManager('https://api.example.com', {
    read: async () => ({ revocations: [], changes: [] }),
    write: async () => undefined,
  });
  jest
    .spyOn(manager, 'snapshot')
    .mockReturnValue({ status: 'authenticated', userId, pending: 0 });
  jest.spyOn(manager, 'scope').mockReturnValue({
    client: new ApiClient({ baseUrl: 'https://api.example.com', fetchImpl }),
    signal: new AbortController().signal,
    current: () => true,
    token: 'test',
  });
  return { manager, fetchImpl };
}

beforeEach(() => {
  const storage = new Map<string, Keychain.UserCredentials>();
  jest.mocked(requestId).mockReset().mockReturnValue(key);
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
});

it('reviews all choices before sending and replays the exact request only for the original user after restart', async () => {
  const { manager, fetchImpl } = session('original');
  fetchImpl
    .mockResolvedValueOnce(success(sample))
    .mockRejectedValueOnce(new Error('connection lost'));
  const first = await renderHook(() =>
    useImportConfirmation(manager, 'original'),
  );
  await waitFor(() => expect(first.result.current.state.stage).toBe('idle'));
  await act(() => first.result.current.prepare(preview, jest.fn()));
  expect(first.result.current.state).toMatchObject({
    stage: 'ready',
    review: { income: '0.30', expense: '0.00' },
  });
  expect(fetchImpl.mock.calls).toHaveLength(1);
  await act(async () => {
    await Promise.all([
      first.result.current.submit(),
      first.result.current.submit(),
    ]);
  });
  expect(first.result.current.state.stage).toBe('pending');
  expect(fetchImpl.mock.calls).toHaveLength(2);
  await first.unmount();

  const other = session('other');
  const switched = await renderHook(() =>
    useImportConfirmation(other.manager, 'other'),
  );
  await waitFor(() => expect(switched.result.current.state.stage).toBe('idle'));
  await act(() => switched.result.current.retry());
  expect(other.fetchImpl).not.toHaveBeenCalled();
  await switched.unmount();

  fetchImpl.mockResolvedValueOnce(success(receipt));
  const resumed = await renderHook(() =>
    useImportConfirmation(manager, 'original'),
  );
  await waitFor(() =>
    expect(resumed.result.current.state.stage).toBe('pending'),
  );
  await act(() => resumed.result.current.retry());
  expect(resumed.result.current.state).toMatchObject({
    stage: 'result',
    receipt,
    review: { income: '0.30', expense: '0.00' },
  });
  const writes = fetchImpl.mock.calls.filter(
    ([, options]) => options?.method === 'POST',
  );
  expect(writes).toHaveLength(2);
  for (const [url, options] of writes) {
    expect(String(url).endsWith(`/imports/${batchId}/confirm`)).toBe(true);
    expect(options?.body).toBe('{"version":5}');
    expect(new Headers(options?.headers).get('Idempotency-Key')).toBe(key);
  }
  expect(requestId).toHaveBeenCalledTimes(1);
  const viewLedger = jest.fn();
  await act(() => resumed.result.current.finish(viewLedger, 'ledger'));
  expect(viewLedger).toHaveBeenCalledWith(
    expect.objectContaining({ batchId }), false, { from: '2026-11-13', to: '2026-11-15' },
  );
});

it('requires a fresh review on version conflict and leaves unavailable receipts for manual accounting checks', async () => {
  const { manager, fetchImpl } = session('original');
  fetchImpl
    .mockResolvedValueOnce(success(sample))
    .mockResolvedValueOnce(conflict('IMPORT_VERSION_CONFLICT'));
  const view = await renderHook(() =>
    useImportConfirmation(manager, 'original'),
  );
  await waitFor(() => expect(view.result.current.state.stage).toBe('idle'));
  await act(() => view.result.current.prepare(preview, jest.fn()));
  await act(() => view.result.current.submit());
  expect(view.result.current.state).toMatchObject({
    stage: 'recheck',
    refresh: true,
  });
  await act(() => view.result.current.retry());
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const refresh = jest.fn();
  await act(() => view.result.current.finish(refresh));
  expect(refresh).toHaveBeenCalledWith(
    expect.objectContaining({ batchId, version: 5, key }),
    true,
  );

  fetchImpl
    .mockResolvedValueOnce(success(sample))
    .mockResolvedValueOnce(conflict('IDEMPOTENCY_RESULT_UNAVAILABLE'));
  await act(() => view.result.current.prepare(preview, jest.fn()));
  await act(() => view.result.current.submit());
  expect(view.result.current.state.stage).toBe('unavailable');
  await act(() => view.result.current.retry());
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it('leaves the batch untouched when a row is undecided or the original request cannot be saved securely', async () => {
  const { manager, fetchImpl } = session('original');
  fetchImpl
    .mockResolvedValueOnce(
      success({
        ...sample,
        rows: [
          row,
          { ...second, review: { ...second.review, explicit: false } },
        ],
      }),
    )
    .mockResolvedValueOnce(success(sample));
  const view = await renderHook(() =>
    useImportConfirmation(manager, 'original'),
  );
  await waitFor(() => expect(view.result.current.state.stage).toBe('idle'));
  await act(() => view.result.current.prepare(preview, jest.fn()));
  expect(view.result.current.state).toMatchObject({
    stage: 'idle',
    message: expect.stringContaining('还没有选择'),
  });
  await act(() => view.result.current.submit());
  expect(fetchImpl).toHaveBeenCalledTimes(1);

  await act(() => view.result.current.prepare(preview, jest.fn()));
  jest
    .mocked(Keychain.setGenericPassword)
    .mockRejectedValueOnce(new Error('storage unavailable'));
  await act(() => view.result.current.submit());
  expect(view.result.current.state.stage).toBe('storageError');
  expect(
    fetchImpl.mock.calls.every(([, options]) => options?.method === 'GET'),
  ).toBe(true);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
