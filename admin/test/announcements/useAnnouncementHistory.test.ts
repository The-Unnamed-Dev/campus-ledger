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
  it('首屏加载成功后记录 loaded 和总数', async () => {
    const source = { history: vi.fn().mockResolvedValue({ items: [row('1')], page: 1, total: 21 }) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['1']);
    expect(result.current.total).toBe(21);
    expect(result.current.loaded).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(source.history).toHaveBeenCalledWith(1);
  });

  it('按页码读取并替换当前页', async () => {
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], page: 1, total: 21 })
        .mockResolvedValueOnce({ items: [row('1')], page: 2, total: 21 }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.goTo(2);
    });

    expect(source.history).toHaveBeenNthCalledWith(2, 2);
    expect(result.current.items.map((it) => it.id)).toEqual(['1']);
    expect(result.current.page).toBe(2);
  });

  it('末页时请求下一页 不再发请求', async () => {
    const source = { history: vi.fn().mockResolvedValue({ items: [row('1')], page: 1, total: 1 }) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.goTo(2);
    });

    expect(source.history).toHaveBeenCalledTimes(1);
  });

  it('刷新后晚到的翻页结果被丢弃，不污染新列表', async () => {
    // 这是内联页曾经的真实缺陷：刷新后旧页不能覆盖新首屏。
    const older = deferred<{ items: AnnouncementReceipt[]; page: number; total: number }>();
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], page: 1, total: 21 })
        .mockImplementationOnce(() => older.promise)
        .mockResolvedValueOnce({ items: [row('4'), row('3')], page: 1, total: 22 }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });

    let pendingMore!: Promise<void>;
    act(() => {
      pendingMore = result.current.goTo(2);
    });

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.items.map((it) => it.id)).toEqual(['4', '3']);

    await act(async () => {
      older.resolve({ items: [row('1')], page: 2, total: 21 });
      await pendingMore;
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['4', '3']);
    expect(result.current.total).toBe(22);
  });

  it('页间存在相同记录时仅显示目标页，避免重复追加', async () => {
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('3'), row('2')], page: 1, total: 21 })
        .mockResolvedValueOnce({ items: [row('2'), row('1')], page: 2, total: 22 }),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.goTo(2);
    });

    expect(result.current.items.map((it) => it.id)).toEqual(['2', '1']);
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
        .mockResolvedValueOnce({ items: [row('1')], page: 1, total: 1 })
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
    const inflight = deferred<{ items: AnnouncementReceipt[]; page: number; total: number }>();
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
      inflight.resolve({ items: [row('1')], page: 1, total: 1 });
      await pending;
    });

    expect(result.current.items).toEqual([]);
    expect(result.current.loaded).toBe(false);
  });

  it('并发翻页 只发一次请求', async () => {
    const inflight = deferred<{ items: AnnouncementReceipt[]; page: number; total: number }>();
    const source = {
      history: vi
        .fn()
        .mockResolvedValueOnce({ items: [row('2')], page: 1, total: 21 })
        .mockImplementationOnce(() => inflight.promise),
    };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    await act(async () => {
      await result.current.refresh();
    });
    let first!: Promise<void>;
    act(() => {
      first = result.current.goTo(2);
    });
    await act(async () => {
      await result.current.goTo(2);
    });
    await act(async () => {
      inflight.resolve({ items: [row('1')], page: 1, total: 1 });
      await first;
    });

    expect(source.history).toHaveBeenCalledTimes(2);
  });

  it('seed 用登录时取回的首屏数据填充，不再重复请求', async () => {
    const source = { history: vi.fn() };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    act(() => {
      result.current.seed({ items: [row('2'), row('1')], page: 1, total: 21 });
    });

    expect(source.history).not.toHaveBeenCalled();
    expect(result.current.items.map((it) => it.id)).toEqual(['2', '1']);
    expect(result.current.total).toBe(21);
    expect(result.current.loaded).toBe(true);
    expect(result.current.loading).toBe(false);
  });

  it('seed 会作废登录前发出的请求，晚到的结果不覆盖首屏', async () => {
    const inflight = deferred<{ items: AnnouncementReceipt[]; page: number; total: number }>();
    const source = { history: vi.fn().mockImplementation(() => inflight.promise) };
    const { result } = renderHook(() => useAnnouncementHistory(source, { onSessionInvalid: vi.fn() }));

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    act(() => {
      result.current.seed({ items: [row('9')], page: 1, total: 1 });
    });
    await act(async () => {
      inflight.resolve({ items: [row('1')], page: 1, total: 1 });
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
    expect(result.current.error).toBe('boom');
  });
});
