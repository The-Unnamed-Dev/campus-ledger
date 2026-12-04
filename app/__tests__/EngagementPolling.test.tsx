import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useEngagement } from '../src/engagement/useEngagement';
import { loadSummary } from '../src/engagement/engagement';

let mockUser = 'first';
const mockManager = { scope: () => {
  const user = mockUser;
  return { current: () => user === mockUser, client: {}, signal: new AbortController().signal };
}, checkInReceipt: () => undefined };
jest.mock('../src/auth/context', () => ({ useSession: () => ({ manager: mockManager, state: { userId: mockUser } }) }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]) }));
jest.mock('../src/engagement/engagement', () => ({ loadSummary: jest.fn() }));
const load = loadSummary as jest.Mock;
function snapshot(businessDay: string, beforeReset = '04:00:00') {
  return { businessDay, serverNow: `2026-12-04T${beforeReset}Z`, nextResetAt: '2026-12-04T16:00:00Z' };
}
beforeEach(() => { jest.useFakeTimers(); AppState.currentState = 'active'; mockUser = 'first'; load.mockReset(); });
afterEach(() => { jest.useRealTimers(); });

test('持续 12 秒响应不被 10 秒轮询作废，异常后可恢复，切换账号丢弃旧响应', async () => {
  load.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(snapshot(mockUser)), 12000)));
  const { result, rerender } = await renderHook(() => useEngagement());
  await act(async () => { jest.advanceTimersByTime(10000); });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(result.current.summary?.businessDay).toBe('first');
  await act(async () => { jest.advanceTimersByTime(8000); });
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { jest.advanceTimersByTime(12000); });
  expect(result.current.summary?.businessDay).toBe('first');
  load.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await result.current.reload(); });
  expect(result.current.error).toBeTruthy();
  expect(result.current.summary?.businessDay).toBe('first');
  let finish: (value: unknown) => void = () => {};
  load.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { result.current.reload(); });
  mockUser = 'second';
  load.mockResolvedValueOnce(snapshot('second'));
  await rerender({});
  await act(async () => { finish(snapshot('stale first')); });
  expect(result.current.summary?.businessDay).toBe('second');
  expect(result.current.error).toBe('');
});

test('业务日结束时清除上一日任务，等待新业务日结果', async () => {
  load.mockResolvedValueOnce(snapshot('2026-12-04', '15:59:58'));
  let finish: (value: unknown) => void = () => {};
  load.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result } = await renderHook(() => useEngagement());
  expect(result.current.summary?.businessDay).toBe('2026-12-04');
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(result.current.summary).toBeUndefined();
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { finish({ businessDay: '2026-12-05', serverNow: '2026-12-04T16:00:01Z', nextResetAt: '2026-12-05T16:00:00Z' }); });
  expect(result.current.summary?.businessDay).toBe('2026-12-05');
});
