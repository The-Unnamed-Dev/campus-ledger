import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/client';
import type { AnnouncementReceipt } from '../../src/api/endpoints';
import { useAnnouncementHistory } from '../../src/announcements/useAnnouncementHistory';

function row(id: string): AnnouncementReceipt {
  return {
    id,
    title: `标题 ${id}`,
    body: `正文 ${id}`,
    publishedAt: '2026-11-23T00:00:00.000Z',
    publisherId: 'a'.repeat(32),
    targetId: null,
    targetAccount: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useAnnouncementHistory', () => {
  it('首屏加载成功后记录 loaded 与 nextBefore', async () => {
    const source = { history: vi.fn().mockResolvedValue({ items: [row('1')], nextBefore: '1' }) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['1']);
    expect(result.current.nextBefore).toBe('1');
    expect(result.current.loaded).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(source.history).toHaveBeenCalledWith();
  });

  it('加载更多用上一页的 nextBefore 作为游标', async () => {
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], nextBefore: '2' })
        .mockResolvedValueOnce({ items: [row('1')], nextBefore: null }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.loadMore();
    });

    expect(source.history).toHaveBeenNthCalledWith(2, '2');
    expect(result.current.items.map((it) => it.id)).toEqual(['3', '2', '1']);
    expect(result.current.nextBefore).toBeNull();
  });

  it('末页时 loadMore 不再发请求', async () => {
    const source = { history: vi.fn().mockResolvedValue({ items: [row('1')], nextBefore: null }) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.loadMore();
    });

    expect(source.history).toHaveBeenCalledTimes(1);
  });

  it('刷新后晚到的「加载更多」结果被丢弃，不污染新列表', async () => {
    // 这是内联页曾经的真实缺陷：刷新改了游标，飞行中的旧请求把旧页追加到新列表后面。
    const older = deferred<{ items: AnnouncementReceipt[]; nextBefore: string | null }>();
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], nextBefore: '2' })
        .mockImplementationOnce(() => older.promise)
        .mockResolvedValueOnce({ items: [row('4'), row('3')], nextBefore: '3' }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });

    let pendingMore!: Promise<void>;
    act(() => {
      pendingMore = result.current.loadMore();
    });

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.items.map((it) => it.id)).toEqual(['4', '3']);

    await act(async () => {
      older.resolve({ items: [row('1')], nextBefore: null });
      await pendingMore;
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['4', '3']);
    expect(result.current.nextBefore).toBe('3');
  });

  it('追加时按 id 去重，服务端游标重叠不产生重复行', async () => {
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], nextBefore: '2' })
        .mockResolvedValueOnce({ items: [row('2'), row('1')], nextBefore: null }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.loadMore();
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['3', '2', '1']);
  });

  it('401 交给上层登出，不显示成加载失败', async () => {
    const onSessionInvalid = vi.fn();
    const source = {
      history: vi.fn().mockRejectedValue(new ApiError(401, 'AUTHENTICATION_FAILED', '身份验证失败')),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid }));

    await act(async () => {
      await result.current.refresh();
    });

    expect(onSessionInvalid).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe('');
    expect(result.current.loading).toBe(false);
  });

  it('503 显示为可读错误并保留已有列表', async () => {
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('1')], nextBefore: null })
        .mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', '服务暂时不可用')),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.error).toBe('服务暂时不可用');
    expect(result.current.items.map((it) => it.id)).toEqual(['1']);
  });

  it('reset 清空列表并作废飞行中的请求', async () => {
    const inflight = deferred<{ items: AnnouncementReceipt[]; nextBefore: string | null }>();
    const source = { history: vi.fn().mockImplementation(() => inflight.promise) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    act(() => {
      result.current.reset();
    });
    await act(async () => {
      inflight.resolve({ items: [row('1')], nextBefore: null });
      await pending;
    });

    expect(result.current.items).toEqual([]);
    expect(result.current.loaded).toBe(false);
  });

  it('并发 loadMore 只发一次请求', async () => {
    const inflight = deferred<{ items: AnnouncementReceipt[]; nextBefore: string | null }>();
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('2')], nextBefore: '2' })
        .mockImplementationOnce(() => inflight.promise),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    let first!: Promise<void>;
    act(() => {
      first = result.current.loadMore();
    });
    await act(async () => {
      await result.current.loadMore();
    });
    await act(async () => {
      inflight.resolve({ items: [row('1')], nextBefore: null });
      await first;
    });

    expect(source.history).toHaveBeenCalledTimes(2);
  });

  it('seed 用登录时取回的首屏数据填充，不再重复请求', async () => {
    const source = { history: vi.fn() };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    act(() => {
      result.current.seed({ items: [row('2'), row('1')], nextBefore: '1' });
    });

    expect(source.history).not.toHaveBeenCalled();
    expect(result.current.items.map((it) => it.id)).toEqual(['2', '1']);
    expect(result.current.nextBefore).toBe('1');
    expect(result.current.loaded).toBe(true);
    expect(result.current.loading).toBe(false);
  });

  it('seed 会作废登录前发出的请求，晚到的结果不覆盖首屏', async () => {
    const inflight = deferred<{ items: AnnouncementReceipt[]; nextBefore: string | null }>();
    const source = { history: vi.fn().mockImplementation(() => inflight.promise) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    act(() => {
      result.current.seed({ items: [row('9')], nextBefore: null });
    });
    await act(async () => {
      inflight.resolve({ items: [row('1')], nextBefore: null });
      await pending;
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['9']);
  });

  it('加载中状态在失败后也必须复位', async () => {
    const source = { history: vi.fn().mockRejectedValue(new Error('boom')) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.loadingMore).toBe(false);
  });
});
