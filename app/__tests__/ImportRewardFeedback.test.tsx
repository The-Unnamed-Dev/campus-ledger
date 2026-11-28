import { act, fireEvent, render } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useSession } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { type ImportReward, loadImportReward, parseImportReward } from '../src/engagement/engagement';
import { ImportRewardFeedback } from '../src/screens/imports/ImportRewardFeedback';

jest.mock('../src/auth/context', () => ({ useSession: jest.fn() }));
jest.mock('../src/engagement/engagement', () => ({
  ...jest.requireActual('../src/engagement/engagement'), loadImportReward: jest.fn(),
}));
const batchId = 'a'.repeat(32), other = 'b'.repeat(32);
const result = (state: ImportReward['state']): ImportReward => ({ batchId, businessDay: '2026-11-25', rulesVersion: 'points-v1', state,
  reward: state === 'granted' ? '35' : state === 'not_granted' ? '0' : null, rewardEntryId: state === 'granted' ? 'c'.repeat(32) : null });
let current: boolean;
let onAppState: (state: string) => void;
function session(userId = 'owner') {
  const manager = { snapshot: () => ({ userId }), scope: () => ({ current: () => current, signal: new AbortController().signal, client: {} }) } as unknown as SessionManager;
  jest.mocked(useSession).mockReturnValue({ manager, state: { status: 'authenticated', userId, pending: 0 } });
  return manager;
}
beforeEach(() => {
  jest.useFakeTimers(); current = true;
  Object.defineProperty(AppState, 'currentState', { configurable: true, writable: true, value: 'active' });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, callback) => {
    onAppState = callback as (state: string) => void;
    return { remove: jest.fn() };
  });
  jest.mocked(loadImportReward).mockReset(); session();
});
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); jest.restoreAllMocks(); });

test('pending 只读轮询后展示该批实发奖励，使用服务端金额和原业务日', async () => {
  jest.mocked(loadImportReward).mockResolvedValueOnce(result('pending')).mockResolvedValueOnce(result('granted'));
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  await act(async () => {});
  expect(view.getByRole('header', { name: '本批次任务奖励' })).toBeTruthy();
  expect(view.getByText(/奖励处理中/).props.accessibilityLiveRegion).toBe('polite');
  await act(async () => { jest.advanceTimersByTime(3000); });
  expect(view.getByText('任务完成 · +35 积分')).toBeTruthy();
  expect(view.getByText('所属业务日 2026-11-25')).toBeTruthy();
  expect(jest.mocked(loadImportReward).mock.calls.every(([, id]) => id === batchId)).toBe(true);
  await act(async () => { jest.advanceTimersByTime(60000); });
  expect(loadImportReward).toHaveBeenCalledTimes(2);
});

test('同日第二批明确没有新增奖励，不展示其他批次的奖励', async () => {
  jest.mocked(loadImportReward).mockResolvedValue(result('not_granted'));
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  await act(async () => {});
  expect(view.getByText(/本批次没有新增任务奖励/)).toBeTruthy();
  expect(view.queryByText(/任务完成/)).toBeNull();
});

test('读取失败提供独立重试，未知旧批次不会伪报零奖励或成功', async () => {
  jest.mocked(loadImportReward).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result('unavailable'));
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  await act(async () => {});
  await act(async () => { fireEvent.press(view.getByRole('button', { name: '重试核对任务奖励' })); });
  expect(view.getByText(/缺少可核对的奖励记录/)).toBeTruthy();
  expect(view.queryByText(/任务完成|没有新增任务奖励/)).toBeNull();
});

test('慢网期间不重复请求，离开页面取消并丢弃迟到结果', async () => {
  let resolve!: (value: ImportReward) => void;
  jest.mocked(loadImportReward).mockReturnValue(new Promise(done => { resolve = done; }));
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  await act(async () => { jest.advanceTimersByTime(12000); onAppState('active'); });
  expect(loadImportReward).toHaveBeenCalledTimes(1);
  const signal = jest.mocked(loadImportReward).mock.calls[0][2];
  await view.unmount(); expect(signal.aborted).toBe(true);
  await act(async () => { resolve(result('granted')); });
  expect(loadImportReward).toHaveBeenCalledTimes(1);
});

test('切换账号不显示上个用户奖励，后台不发起轮询，回前台再恢复', async () => {
  jest.mocked(loadImportReward).mockResolvedValueOnce(result('granted')).mockResolvedValueOnce({ ...result('pending'), batchId: other });
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  await act(async () => {});
  session('other');
  Object.defineProperty(AppState, 'currentState', { value: 'background' });
  await view.rerender(<ImportRewardFeedback batchId={other} />);
  expect(view.queryByText(/任务完成/)).toBeNull();
  expect(loadImportReward).toHaveBeenCalledTimes(1);
  Object.defineProperty(AppState, 'currentState', { value: 'active' });
  await act(async () => { onAppState('active'); });
  expect(jest.mocked(loadImportReward).mock.calls[1][1]).toBe(other);
});

test('原会话失效后丢弃旧响应', async () => {
  let resolve!: (value: ImportReward) => void;
  jest.mocked(loadImportReward).mockReturnValue(new Promise(done => { resolve = done; }));
  const view = await render(<ImportRewardFeedback batchId={batchId} />);
  current = false;
  await act(async () => { resolve(result('granted')); });
  expect(view.queryByText(/任务完成/)).toBeNull();
});

test('严格核对批次、日、奖励金额与状态，不接受摘要或伪造成功', () => {
  expect(parseImportReward(result('granted'), batchId)).toEqual(result('granted'));
  for (const invalid of [
    { ...result('granted'), batchId: other }, { ...result('granted'), reward: '0' },
    { ...result('granted'), reward: '9223372036854775808' }, { ...result('granted'), reward: '1.5' },
    { ...result('pending'), reward: '20' }, { ...result('not_granted'), rewardEntryId: 'c'.repeat(32) },
    { ...result('granted'), businessDay: '2026-02-30' }, { ...result('granted'), rulesVersion: 'points-v2' },
    { ...result('granted'), rewardEntryId: null }, { ...result('unavailable'), reward: '0' },
  ]) expect(() => parseImportReward(invalid, batchId)).toThrow();
});
