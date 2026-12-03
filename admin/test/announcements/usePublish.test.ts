import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/client';
import type { AnnouncementReceipt } from '../../src/api/endpoints';
import { PendingPublishes } from '../../src/announcements/pending';
import { usePublish, type PublishDependencies } from '../../src/announcements/usePublish';

const ADMIN = 'a'.repeat(32);

const receipt = (id: string): AnnouncementReceipt => ({
  id,
  title: '维护通知',
  body: '周五维护',
  publishedAt: '2026-11-23T00:00:00.000Z',
  publisherId: ADMIN,
  targetId: null,
  targetAccount: null,
});

function setup(overrides: Partial<PublishDependencies> = {}) {
  const keys = ['key-1', 'key-2', 'key-3'];
  let index = 0;
  const pending = new PendingPublishes(() => {
    const key = keys[index];
    index += 1;
    if (key === undefined) throw new Error('测试用尽了幂等键');
    return key;
  });
  const deps: PublishDependencies = {
    publish: vi.fn().mockResolvedValue(receipt('r1')),
    pending,
    userId: ADMIN,
    isCurrent: () => true,
    onSessionInvalid: vi.fn(),
    onPublished: vi.fn(),
    ...overrides,
  };
  return { deps, pending, hook: renderHook(() => usePublish(deps)) };
}

describe('usePublish', () => {
  it('成功后清空表单、展示回执并刷新记录', async () => {
    const { deps, hook } = setup();
    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(deps.publish).toHaveBeenCalledWith(
      { title: '维护通知', body: '周五维护' },
      'key-1',
    );
    expect(hook.result.current.title).toBe('');
    expect(hook.result.current.body).toBe('');
    expect(hook.result.current.tone).toBe('success');
    expect(hook.result.current.message).toContain('r1');
    expect(deps.onPublished).toHaveBeenCalledTimes(1);
    expect(deps.pending.has(ADMIN)).toBe(false);
  });

  it('发布成功提示显示五秒，自动收起时保留新草稿', async () => {
    vi.useFakeTimers();
    try {
      const { hook } = setup();
      act(() => {
        hook.result.current.setTitle('维护通知');
        hook.result.current.setBody('周五维护');
      });
      await act(async () => {
        await hook.result.current.submit();
      });

      act(() => {
        vi.advanceTimersByTime(4_999);
        hook.result.current.setTitle('下一条公告');
      });
      expect(hook.result.current.tone).toBe('success');
      expect(hook.result.current.message).toContain('r1');

      act(() => vi.advanceTimersByTime(1));
      expect(hook.result.current.tone).toBe('idle');
      expect(hook.result.current.message).toBe('');
      expect(hook.result.current.title).toBe('下一条公告');
    } finally {
      vi.useRealTimers();
    }
  });

  it('提交前去除首尾空白', async () => {
    const { deps, hook } = setup();
    act(() => {
      hook.result.current.setTitle('  维护通知  ');
      hook.result.current.setBody('\n周五维护\n');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(deps.publish).toHaveBeenCalledWith({ title: '维护通知', body: '周五维护' }, 'key-1');
  });

  it('标题或正文为空时不发请求', async () => {
    const { deps, hook } = setup();
    act(() => {
      hook.result.current.setTitle('   ');
      hook.result.current.setBody('正文');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(deps.publish).not.toHaveBeenCalled();
    expect(hook.result.current.tone).toBe('error');
  });

  it('结果未确认时保留幂等键，重试复用同一个键', async () => {
    const publish = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', '服务暂时不可用'))
      .mockResolvedValueOnce(receipt('r2'));
    const { hook } = setup({ publish });

    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });
    await act(async () => {
      await hook.result.current.submit();
    });
    expect(hook.result.current.tone).toBe('warning');
    expect(hook.result.current.message).toContain('未确认');
    // 表单内容必须保留，否则用户无法「用原内容重试」。
    expect(hook.result.current.title).toBe('维护通知');

    await act(async () => {
      await hook.result.current.submit();
    });

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0]?.[1]).toBe('key-1');
    expect(publish.mock.calls[1]?.[1]).toBe('key-1');
    expect(hook.result.current.tone).toBe('success');
  });

  it('服务端明确拒绝（4xx）时丢弃待确认状态，允许改内容重发', async () => {
    const publish = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(400, 'ANNOUNCEMENT_INVALID', '请检查公告内容'))
      .mockResolvedValueOnce(receipt('r3'));
    const { deps, hook } = setup({ publish });

    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(hook.result.current.tone).toBe('error');
    expect(hook.result.current.message).toBe('请检查公告内容');
    expect(deps.pending.has(ADMIN)).toBe(false);

    act(() => {
      hook.result.current.setTitle('改过的标题');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    // 新内容拿到新键：旧键对应的内容已被服务端拒绝。
    expect(publish.mock.calls[1]?.[1]).toBe('key-2');
    expect(publish.mock.calls[1]?.[0]).toEqual({ title: '改过的标题', body: '周五维护' });
  });

  it('内容与原待确认公告不同时恢复原内容且不发请求', async () => {
    const publish = vi.fn().mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', '暂时不可用'));
    const { hook } = setup({ publish });

    act(() => {
      hook.result.current.setTitle('原标题');
      hook.result.current.setBody('原正文');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    act(() => {
      hook.result.current.setTitle('新标题');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(hook.result.current.title).toBe('原标题');
    expect(hook.result.current.tone).toBe('warning');
    expect(hook.result.current.message).toContain('核对原内容');
  });

  it('401 触发登出并保留待确认公告，重新登录后可恢复', async () => {
    const onSessionInvalid = vi.fn();
    const publish = vi.fn().mockRejectedValueOnce(new ApiError(401, 'AUTHENTICATION_FAILED', '身份验证失败'));
    const { deps, hook } = setup({ publish, onSessionInvalid });

    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(onSessionInvalid).toHaveBeenCalledWith('身份验证失败');
    expect(deps.pending.get(ADMIN)?.key).toBe('key-1');

    hook.unmount();
    const resumed = renderHook(() => usePublish(deps));
    expect(resumed.result.current.title).toBe('维护通知');
    expect(resumed.result.current.body).toBe('周五维护');
    expect(resumed.result.current.tone).toBe('warning');
  });

  it('提交中重复提交被拦住，只发一次请求', async () => {
    let release!: (value: AnnouncementReceipt) => void;
    const publish = vi.fn().mockImplementation(
      () => new Promise<AnnouncementReceipt>((resolve) => {
        release = resolve;
      }),
    );
    const { hook } = setup({ publish });

    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = hook.result.current.submit();
      second = hook.result.current.submit();
    });
    await act(async () => {
      await second;
    });
    await act(async () => {
      release(receipt('r9'));
      await first;
    });

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('网络中断（status 0）按结果未确认处理', async () => {
    const publish = vi.fn().mockRejectedValueOnce(new ApiError(0, 'SERVICE_UNAVAILABLE', '网络中断，发布结果未确认'));
    const { deps, hook } = setup({ publish });

    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('周五维护');
    });
    await act(async () => {
      await hook.result.current.submit();
    });

    expect(hook.result.current.tone).toBe('warning');
    expect(deps.pending.has(ADMIN)).toBe(true);
    expect(deps.onPublished).not.toHaveBeenCalled();
  });

  it('重新渲染在无待确认公告时不清空用户已输入的内容', () => {
    const { hook } = setup();
    act(() => {
      hook.result.current.setTitle('正在输入');
    });
    hook.rerender();
    expect(hook.result.current.title).toBe('正在输入');
  });

  it('缺少回执的成功响应保留原稿和幂等键', async () => {
    const publish = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(receipt('r10'));
    const { deps, hook } = setup({ publish });
    act(() => {
      hook.result.current.setTitle('维护通知');
      hook.result.current.setBody('原正文');
    });
    await act(() => hook.result.current.submit());

    expect(hook.result.current.message).toContain('未确认');
    expect(deps.pending.get(ADMIN)?.key).toBe('key-1');
    await act(() => hook.result.current.submit());
    expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
    expect(hook.result.current.tone).toBe('success');
  });
});
