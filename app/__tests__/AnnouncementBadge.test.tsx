import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { type AnnouncementMarker, listAnnouncementMarkers } from '../src/announcements/announcementApi';
import { useAnnouncementBadge } from '../src/announcements/useAnnouncementBadge';
import { useSession } from '../src/auth/context';

jest.mock('../src/auth/context');
jest.mock('../src/announcements/announcementApi', () => ({
  ...jest.requireActual('../src/announcements/announcementApi'),
  listAnnouncementMarkers: jest.fn(),
}));

test('首页定时检查各页未读，已读记录持久保存并按账号隔离', async () => {
  jest.useFakeTimers();
  const initialAppState = AppState.currentState;
  AppState.currentState = 'active';
  const latest: AnnouncementMarker = { id: 'new', publishedAt: new Date().toISOString() };
  const earlier: AnnouncementMarker = { id: 'old', publishedAt: new Date(Date.now() - 1000).toISOString() };
  const stored = new Map<string, string>();
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async options => {
    const service = options?.service ?? '';
    const password = stored.get(service);
    return password ? { username: 'viewed', password, service, storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH } : false;
  });
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (_name, value, options) => {
    const service = options?.service ?? '';
    stored.set(service, value);
    return { service, storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH };
  });
  const read = jest.mocked(listAnnouncementMarkers);
  const manager = { scope: () => ({ client: {}, current: () => true, signal: new AbortController().signal }) };
  let userId = 'first';
  jest.mocked(useSession).mockImplementation(() => ({
    manager, state: { status: 'authenticated', userId },
  }) as unknown as ReturnType<typeof useSession>);

  try {
    read.mockResolvedValue({ items: [], nextBefore: null });
    const view = await renderHook(() => useAnnouncementBadge(true));
    expect(view.result.current.unread).toBe(false);
    read.mockImplementation(async (_client, before) => before
      ? { items: [earlier], nextBefore: null }
      : { items: [latest], nextBefore: latest.id });
    await act(async () => { jest.advanceTimersByTime(30_000); });
    expect(view.result.current.unread).toBe(true);
    await act(async () => { view.result.current.markRead(latest); });
    expect(view.result.current.unread).toBe(true);
    expect(view.result.current.read?.has(earlier.id)).toBe(false);
    await act(async () => { view.result.current.markRead(earlier); });
    expect(view.result.current.unread).toBe(false);
    await view.unmount();

    const restored = await renderHook(() => useAnnouncementBadge(true));
    expect(restored.result.current.unread).toBe(false);
    userId = 'second';
    await restored.rerender(undefined);
    expect(restored.result.current.unread).toBe(true);
    await restored.unmount();
  } finally {
    AppState.currentState = initialAppState;
    jest.useRealTimers();
    jest.restoreAllMocks();
  }
});

test('本机已读记录读取失败时，仍可在当前会话标记且保留已有记录', async () => {
  const save = jest.mocked(Keychain.setGenericPassword);
  save.mockClear();
  jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('local read failed'));
  jest.mocked(useSession).mockReturnValue({
    manager: {}, state: { status: 'authenticated', userId: 'local-read-failed' },
  } as ReturnType<typeof useSession>);
  const view = await renderHook(() => useAnnouncementBadge(false));
  const marker = { id: 'notice', publishedAt: new Date().toISOString() };
  await act(async () => { view.result.current.markRead(marker); });
  expect(view.result.current.read?.has(marker.id)).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await view.unmount();
});
