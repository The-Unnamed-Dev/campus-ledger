/**
 * 发布公告的表单状态与提交流程。
 *
 * 流程对应 docs/api/issue-106-announcements.md 的重试语义：
 * 1. 提交前向 PendingPublishes 要一个幂等键（内容不变则复用原键）；
 * 2. 内容与原待确认公告不同时，恢复原内容让用户核对，不发请求；
 * 3. 失败按 classifyFailure 分派：discard / retain / sign-out；
 * 4. 成功后才清空表单并刷新记录。
 *
 * 组件只负责渲染；这里的行为可以脱离 DOM 单测。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { AnnouncementReceipt, AnnouncementDraft } from '../api/endpoints';
import { classifyFailure, payloadOf, type PendingPublish, type PendingPublishes } from './pending';

export interface PublishState {
  title: string;
  body: string;
  /** 提交中：按钮禁用，避免重复点击产生第二个幂等键。 */
  submitting: boolean;
  /** 面向用户的状态/错误文案。 */
  message: string;
  /** 状态种类：决定提示的视觉级别。 */
  tone: 'idle' | 'info' | 'success' | 'warning' | 'error';
  /** 最近一次成功的回执（用于展示公告编号）。 */
  receipt: AnnouncementReceipt | null;
}

export interface PublishDependencies {
  publish(draft: AnnouncementDraft, idempotencyKey: string): Promise<AnnouncementReceipt>;
  pending: PendingPublishes;
  userId: string;
  isCurrent(): boolean;
  /** 会话失效时由页面登出。 */
  onSessionInvalid: (message: string) => void;
  /** 发布成功后刷新记录。 */
  onPublished: () => void;
}

const INITIAL: PublishState = {
  title: '',
  body: '',
  submitting: false,
  message: '',
  tone: 'idle',
  receipt: null,
};
const SUCCESS_MESSAGE_MS = 5_000;

export interface PublishController extends PublishState {
  setTitle(value: string): void;
  setBody(value: string): void;
  submit(): Promise<void>;
}

function restoreDraft(state: PublishState, pending: PendingPublish): PublishState {
  return {
    ...state,
    title: pending.payload.title,
    body: pending.payload.body,
    message: '已恢复待确认公告，请核对原内容后重试',
    tone: 'warning',
  };
}

export function usePublish(deps: PublishDependencies): PublishController {
  const [state, setState] = useState<PublishState>(() => {
    const pending = deps.pending.get(deps.userId);
    return pending === undefined ? INITIAL : restoreDraft(INITIAL, pending);
  });
  const inFlight = useRef(false);
  const { receipt, tone } = state;

  useEffect(() => {
    if (tone !== 'success' || receipt === null) return;
    const timer = setTimeout(() => {
      setState((previous) => previous.tone === 'success' && previous.receipt === receipt
        ? { ...previous, message: '', tone: 'idle' }
        : previous);
    }, SUCCESS_MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [receipt, tone]);

  const submit = useCallback(async () => {
    if (!deps.isCurrent() || inFlight.current) return;
    const draft: AnnouncementDraft = { title: state.title.trim(), body: state.body.trim() };
    if (draft.title === '' || draft.body === '') {
      setState((previous) => ({ ...previous, message: '标题和正文都不能为空', tone: 'error' }));
      return;
    }

    const outcome = deps.pending.prepare(deps.userId, payloadOf(draft.title, draft.body));
    if (outcome.kind === 'conflict') {
      // 内容与原待确认公告不同：不能换键重发（可能重复发布），也不能用旧键配新内容（服务端 409）。
      setState((previous) => restoreDraft(previous, outcome.pending));
      return;
    }

    inFlight.current = true;
    setState((previous) => ({ ...previous, submitting: true, message: '正在发布…', tone: 'info' }));
    try {
      const receipt = await deps.publish(draft, outcome.pending.key);
      // 会话已切换时保留原键。同一账号稍后重试仍能拿到原回执。
      if (!deps.isCurrent()) return;
      if (typeof receipt?.id !== 'string' || receipt.id === '') throw new Error('服务响应缺少公告回执');
      deps.pending.resolve(deps.userId);
      setState({
        title: '',
        body: '',
        submitting: false,
        message: `已发布 · 编号 ${receipt.id}`,
        tone: 'success',
        receipt,
      });
      deps.onPublished();
    } catch (error) {
      if (!deps.isCurrent()) return;
      const status = error instanceof ApiError ? error.status : 0;
      const detail = error instanceof Error ? error.message : '发布失败';
      const disposition = classifyFailure({ status });
      if (disposition === 'discard') {
        // 服务端明确拒绝：没有写入，丢弃待确认状态，用户可改内容后重新发布。
        deps.pending.resolve(deps.userId);
        setState((previous) => ({ ...previous, submitting: false, message: detail, tone: 'error' }));
        return;
      }
      if (disposition === 'sign-out') {
        // 待确认状态保留：重新登录后恢复（pending 按 userId 归档）。
        setState((previous) => ({ ...previous, submitting: false, message: '', tone: 'idle' }));
        deps.onSessionInvalid(detail);
        return;
      }
      // 结果未确认：保留键与原载荷，提示用户用原内容重试。
      setState((previous) => ({
        ...previous,
        submitting: false,
        message: '发布结果未确认，请保留原内容重试',
        tone: 'warning',
      }));
    } finally {
      inFlight.current = false;
    }
  }, [state.title, state.body, deps]);

  return useMemo(
    () => ({
      ...state,
      setTitle: (value: string) => setState((previous) => ({ ...previous, title: value })),
      setBody: (value: string) => setState((previous) => ({ ...previous, body: value })),
      submit,
    }),
    [state, submit],
  );
}
