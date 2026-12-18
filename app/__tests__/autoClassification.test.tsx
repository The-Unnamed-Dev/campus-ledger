import { act, render, renderHook, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AutoClassificationSheet } from '../src/screens/ledger/AutoClassificationSheet';
import { ApiError } from '../src/api/client';
import {
  classificationMessage, classificationNotice, defaultClassificationRange,
  latestClassification, validClassificationRange, type ClassificationJob, type PendingClassification,
} from '../src/screens/ledger/classificationApi';
import { useClassification } from '../src/screens/ledger/useClassification';

const dates = { startOn: '2026-11-01', endOn: '2026-11-30' };
const id = 'a'.repeat(32);
const otherId = 'b'.repeat(32);
const original: PendingClassification = { ...dates, operationId: id, noticeVersion: classificationNotice };
const waiting: ClassificationJob = {
  ...dates, operationId: id, status: 'queued', reason: null, totalCount: 100,
  processedCount: 0, succeededCount: 0, remainingCount: 100, chargedPoints: '0',
};
const partial: ClassificationJob = {
  ...waiting, status: 'stopped', reason: 'points_exhausted',
  processedCount: 70, succeededCount: 70, remainingCount: 30, chargedPoints: '67',
};

const mockClient = { get: jest.fn(), put: jest.fn() };
const mockRead = jest.fn<Promise<PendingClassification | undefined>, []>();
const mockSave = jest.fn<Promise<void>, [PendingClassification]>();
const mockClear = jest.fn<Promise<void>, []>();
const mockScope = jest.fn();
const mockManager = { baseUrl: 'https://fixture.invalid', scope: mockScope };
const mockRequestId = jest.fn();
let saved: PendingClassification | undefined;

jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../src/auth/context', () => ({
  useSession: () => ({ manager: mockManager, state: { userId: 'fixture-user' } }),
}));
jest.mock('../src/auth/operations', () => ({ requestId: () => mockRequestId() }));
jest.mock('../src/screens/ledger/classificationStorage', () => ({
  classificationStorage: () => ({ read: mockRead, save: mockSave, clear: mockClear }),
}));

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  saved = undefined;
  mockRequestId.mockReturnValue('a'.repeat(48));
  mockRead.mockImplementation(async () => saved);
  mockSave.mockImplementation(async request => { saved = request; });
  mockClear.mockImplementation(async () => { saved = undefined; });
  mockScope.mockImplementation(() => ({ client: mockClient, signal: new AbortController().signal, current: () => true }));
});

it('默认范围从月初到北京时间当天，跨月和跨年都按当天计算', () => {
  expect(defaultClassificationRange(new Date('2024-02-29T15:59:59Z'))).toEqual({
    startOn: '2024-02-01', endOn: '2024-02-29',
  });
  expect(defaultClassificationRange(new Date('2024-02-29T16:00:00Z'))).toEqual({
    startOn: '2024-03-01', endOn: '2024-03-01',
  });
  expect(defaultClassificationRange(new Date('2026-12-31T16:00:00Z'))).toEqual({
    startOn: '2027-01-01', endOn: '2027-01-01',
  });
});

it.each([
  [{ startOn: '2024-02-29', endOn: '2024-02-29' }, true],
  [{ startOn: '2000-01-01', endOn: '2099-12-31' }, true],
  [{ startOn: '2025-02-29', endOn: '2025-03-01' }, false],
  [{ startOn: '2026-11-10', endOn: '2026-11-01' }, false],
  [{ startOn: '1999-12-31', endOn: '2000-01-01' }, false],
] as const)('校验日期范围 %j', (range, valid) => {
  expect(validClassificationRange(range)).toBe(valid);
});

it('先持久保存授权请求，同一时刻重复点击只发出一个请求', async () => {
  mockClient.get.mockResolvedValue(null);
  mockClient.put.mockImplementation(async () => {
    expect(saved).toEqual(original);
    return waiting;
  });
  const { result } = await renderHook(() => useClassification(true, jest.fn()));
  await waitFor(() => expect(result.current.ready).toBe(true));
  await act(async () => {
    await Promise.all([result.current.start(dates), result.current.start(dates)]);
  });
  expect(mockClient.put).toHaveBeenCalledTimes(1);
  expect(mockClient.put).toHaveBeenCalledWith(`/ai/classification-jobs/${id}`, {
    ...dates, consent: { accepted: true, noticeVersion: classificationNotice },
  }, { signal: expect.anything() });
  expect(result.current.active).toBe(true);
  expect(saved).toBeUndefined();
});

it('响应丢失并退出后仍查询同一键，404 后显式重试复用原授权和日期', async () => {
  mockClient.get.mockResolvedValueOnce(null).mockRejectedValueOnce(new ApiError('NOT_FOUND', '', 404));
  mockClient.put.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', ''));
  const first = await renderHook(() => useClassification(true, jest.fn()));
  await waitFor(() => expect(first.result.current.ready).toBe(true));
  await act(async () => first.result.current.start(dates));
  expect(saved).toEqual(original);
  expect(first.result.current.error).toContain('网络连接中断');
  await first.unmount();

  const onTerminal = jest.fn();
  const second = await renderHook(() => useClassification(true, onTerminal));
  await waitFor(() => expect(second.result.current.error).toContain('尚无法确认原任务'));
  expect(mockClient.get).toHaveBeenLastCalledWith(`/ai/classification-jobs/${id}`, { signal: expect.anything() });
  mockClient.put.mockResolvedValueOnce(partial);
  await act(async () => second.result.current.retry());
  expect(mockRequestId).toHaveBeenCalledTimes(1);
  expect(mockClient.put.mock.calls[0].slice(0, 2)).toEqual(mockClient.put.mock.calls[1].slice(0, 2));
  expect(second.result.current.job).toEqual(partial);
  expect(onTerminal).toHaveBeenCalledTimes(1);
  expect(saved).toBeUndefined();
  expect(classificationMessage(partial)).toContain('剩余 30 笔');
});

it('503 或旧实例 404 不允许丢弃未知请求或换键', async () => {
  saved = original;
  mockClient.get.mockRejectedValue(new ApiError('SERVICE_UNAVAILABLE', '', 503));
  const { result } = await renderHook(() => useClassification(true, jest.fn()));
  await waitFor(() => expect(result.current.pending).toEqual(original));
  await act(async () => result.current.start({ startOn: '2026-10-01', endOn: '2026-10-31' }));
  expect(mockRequestId).not.toHaveBeenCalled();
  expect(mockClient.put).not.toHaveBeenCalled();
  expect(mockClear).not.toHaveBeenCalled();
});

it('服务端报告其他分类正在进行时读取该账号原任务', async () => {
  const existing = { ...waiting, operationId: otherId };
  mockClient.get.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
  mockClient.put.mockRejectedValue(new ApiError('REQUEST_IN_PROGRESS', '', 409, { operationId: otherId }));
  const { result } = await renderHook(() => useClassification(true, jest.fn()));
  await waitFor(() => expect(result.current.ready).toBe(true));
  await act(async () => result.current.start(dates));
  expect(result.current.job).toEqual(existing);
  expect(mockClient.get).toHaveBeenLastCalledWith(`/ai/classification-jobs/${otherId}`, { signal: expect.anything() });
  expect(saved).toBeUndefined();
});

it('积分不足由服务端明确拒绝，允许补积分后发起新请求', async () => {
  mockClient.get.mockResolvedValue(null);
  mockClient.put.mockRejectedValueOnce(new ApiError('POINTS_INSUFFICIENT', '', 409));
  const { result } = await renderHook(() => useClassification(true, jest.fn()));
  await waitFor(() => expect(result.current.ready).toBe(true));
  await act(async () => result.current.start(dates));
  expect(result.current.error).toContain('至少 50 积分');
  expect(result.current.ready).toBe(true);
  expect(saved).toBeUndefined();
});

it('空账、故障和正常完成保持各自的终态文案', () => {
  expect(classificationMessage({ ...partial, status: 'completed', reason: 'no_entries' })).toContain('没有待分类账单');
  expect(classificationMessage({ ...partial, status: 'failed', reason: 'provider_rejected' })).toContain('已中止');
  expect(classificationMessage({ ...partial, status: 'completed', reason: 'finished' })).toContain('已完成');
});

it('进度超界或积分不符合整数契约时拒绝显示任务', async () => {
  mockClient.get.mockResolvedValueOnce({ ...waiting, processedCount: 101 }).mockResolvedValueOnce({
    ...waiting, chargedPoints: '2.5',
  });
  const scope = mockManager.scope();
  await expect(latestClassification(scope.client, scope.signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  await expect(latestClassification(scope.client, scope.signal)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('回到前台按原操作键刷新服务端进度，终态只触发一次账单刷新', async () => {
  let resume: ((next: 'active') => void) | undefined;
  jest.mocked(AppState.addEventListener).mockImplementation((_event, listener) => {
    resume = listener;
    return { remove: jest.fn() };
  });
  mockClient.get.mockResolvedValueOnce(waiting).mockResolvedValue(partial);
  const settled = jest.fn();
  const { result } = await renderHook(() => useClassification(true, settled));
  await waitFor(() => expect(resume).toBeDefined());
  await act(async () => { resume?.('active'); });
  await waitFor(() => expect(result.current.job).toEqual(partial));
  expect(mockClient.get).toHaveBeenLastCalledWith(`/ai/classification-jobs/${id}`, { signal: expect.anything() });
  await act(async () => result.current.refresh());
  expect(settled).toHaveBeenCalledTimes(1);
});

it('进度条提供可访问性数值，部分结束时播报成功数、实扣和剩余笔数', async () => {
  const actions = { refresh: jest.fn(), retry: jest.fn(), start: jest.fn(), prepare: jest.fn(), dismissCompleted: jest.fn() };
  const show = (job: ClassificationJob, active: boolean) => (
    <SafeAreaProvider>
      <AutoClassificationSheet classification={{ ...actions, job, active, busy: false, ready: true, error: '' }}
        onClose={jest.fn()} returnFocus={{ current: null }} />
    </SafeAreaProvider>
  );
  const screen = await render(show({ ...partial, status: 'running', reason: null }, true));
  expect(screen.getByRole('progressbar', {
    name: '自动分类进度', value: { min: 0, max: 100, now: 70 },
  })).toBeOnTheScreen();
  await screen.rerender(show(partial, false));
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByText('已成功分类 70 笔，共消耗 67 积分')).toHaveProp('accessibilityLiveRegion', 'polite');
  expect(screen.getByText('积分已用尽，剩余 30 笔未分类')).toHaveProp('accessibilityLiveRegion', 'polite');
});

it('前一个账单页面的发起仍在途时，新页面可以手动重新查询', async () => {
  mockClient.get.mockResolvedValueOnce(null).mockResolvedValue(waiting);
  let accept: ((job: ClassificationJob) => void) | undefined;
  mockClient.put.mockImplementation(() => new Promise<ClassificationJob>(resolve => { accept = resolve; }));
  const first = await renderHook(() => useClassification(true, jest.fn()));
  let start: Promise<void> | undefined;
  await act(async () => { start = first.result.current.start(dates); });
  await waitFor(() => expect(accept).toBeDefined());
  await first.unmount();
  const second = await renderHook(() => useClassification(true, jest.fn()));
  expect(second.result.current.error).toContain('重新查询');
  await act(async () => { accept?.(waiting); await start; });
  await act(async () => second.result.current.refresh());
  expect(second.result.current.job).toEqual(waiting);
  expect(mockClient.put).toHaveBeenCalledTimes(1);
});

it('历史已完成任务打开时不回显，本次完成当下回显，关闭重开回到编辑态', async () => {
  const finished: ClassificationJob = {
    ...dates,
    operationId: otherId,
    status: 'completed',
    reason: 'finished',
    totalCount: 5,
    processedCount: 5,
    succeededCount: 5,
    remainingCount: 0,
    chargedPoints: '12',
  };
  mockClient.get.mockResolvedValue(finished);
  const onTerminal = jest.fn();
  const hook = await renderHook(
    ({ visible }: { visible: boolean }) => useClassification(visible, onTerminal),
    { initialProps: { visible: true } },
  );
  await waitFor(() => expect(hook.result.current.ready).toBe(true));
  expect(hook.result.current.job).toBeNull();
  expect(onTerminal).not.toHaveBeenCalled();

  // 本次发起并立刻完成时，弹窗开着应回显本次结果
  const startedFinished: ClassificationJob = { ...finished, operationId: id };
  mockClient.put.mockResolvedValueOnce(startedFinished);
  await act(async () => hook.result.current.start(dates));
  expect(hook.result.current.job).toEqual(startedFinished);
  expect(onTerminal).toHaveBeenCalledTimes(1);

  // 关闭弹窗再重新打开，不再回显上次已完成结果，直接进编辑态
  await hook.rerender({ visible: false });
  expect(hook.result.current.job).toBeNull();
  await hook.rerender({ visible: true });
  await waitFor(() => expect(hook.result.current.ready).toBe(true));
  expect(hook.result.current.job).toBeNull();
});

it('进行中任务关闭弹窗后再打开仍恢复进度；弹窗关闭后在后台完成时刷新账单但不残留结果', async () => {
  let resume: ((next: 'active') => void) | undefined;
  jest.mocked(AppState.addEventListener).mockImplementation((_event, listener) => {
    resume = listener;
    return { remove: jest.fn() };
  });
  mockClient.get.mockResolvedValueOnce(null).mockResolvedValueOnce(waiting).mockResolvedValue(partial);
  const onTerminal = jest.fn();
  const hook = await renderHook(
    ({ visible }: { visible: boolean }) => useClassification(visible, onTerminal),
    { initialProps: { visible: true } },
  );
  await waitFor(() => expect(hook.result.current.ready).toBe(true));

  mockClient.put.mockResolvedValueOnce(waiting);
  await act(async () => hook.result.current.start(dates));
  expect(hook.result.current.active).toBe(true);

  // 关闭弹窗时，进行中任务保留
  await hook.rerender({ visible: false });
  expect(hook.result.current.job).toEqual(waiting);
  expect(hook.result.current.active).toBe(true);

  // 重新打开时仍继续恢复进行中任务
  await hook.rerender({ visible: true });
  await waitFor(() => expect(hook.result.current.job).toEqual(waiting));

  // 再次关闭弹窗后，后台轮询/前台恢复收到终态：触发账单刷新，但不把终态留给下次重开
  await hook.rerender({ visible: false });
  await act(async () => { resume?.('active'); });
  await waitFor(() => expect(onTerminal).toHaveBeenCalledTimes(1));
  expect(hook.result.current.job).toBeNull();
});
