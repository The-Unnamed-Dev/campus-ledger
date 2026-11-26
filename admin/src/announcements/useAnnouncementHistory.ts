/**
 * 公告发布记录的游标分页状态。
 *
 * 关键约束来自接口契约（docs/api/issue-106-announcements.md）：
 * - 每页最多 50 条，倒序；`nextBefore` 作为下一页的 `before`，null 表示末页；
 * - 分页游标与「刷新」会互相竞争：刷新后游标变了，正在飞行的「加载更多」
 *   必须作废，否则它会把旧游标的结果追加到新列表后面，产生错序与重复。
 *
 * 这里用请求代次（generation）而不是「比对游标」来做这件事：代次在每次刷新时
 * 自增，晚到的旧请求携带旧代次，一律丢弃。
 */
import { useCallback, useRef, useState } from 'react';
import { isSessionInvalid } from '../api/client';
import type { AnnouncementReceipt } from '../api/endpoints';

export interface HistoryState {
  items: AnnouncementReceipt[];
  /** 下一页游标；null 表示已到末页。 */
  nextBefore: string | null;
  /** 首屏加载中（用于整块骨架屏）。 */
  loading: boolean;
  /** 追加加载中（用于「加载更多」按钮）。 */
  loadingMore: boolean;
  /** 面向用户的错误文案；空串表示无错误。 */
  error: string;
  /** 首屏已成功加载过（用于区分「空数据」与「还没加载」）。 */
  loaded: boolean;
}

export interface HistorySource {
  history(before?: string): Promise<{ items: AnnouncementReceipt[]; nextBefore: string | null }>;
}

export interface HistoryController extends HistoryState {
  refresh(): Promise<void>;
  loadMore(): Promise<void>;
  reset(): void;
  /**
   * 用登录时已取回的首屏数据填充列表。
   *
   * 登录路径必须先用一个管理接口确认权限（普通账号在那里拿 403）；
   * 既然这次请求已经拿到了首屏，就不要再为同一页发第二次请求。
   */
  seed(page: { items: AnnouncementReceipt[]; nextBefore: string | null }): void;
}

const INITIAL: HistoryState = {
  items: [],
  nextBefore: null,
  loading: false,
  loadingMore: false,
  error: '',
  loaded: false,
};

export interface HistoryOptions {
  /** 会话失效时的回调：401/403 不该显示成「加载失败」。 */
  onSessionInvalid: () => void;
}

export function useAnnouncementHistory(
  source: HistorySource,
  options: HistoryOptions,
): HistoryController {
  const [state, setState] = useState<HistoryState>(INITIAL);
  const generation = useRef(0);
  const inFlight = useRef(false);

  // 回调放进 ref，而不是让 refresh/loadMore 依赖 options 对象。
  // 调用方普遍写 useAnnouncementHistory(source, { onSessionInvalid: fn })，
  // 内联对象每次渲染都是新引用；若直接进依赖数组，返回的 refresh 也会每次变化，
  // 把「登录后加载一次」的 effect 变成每次渲染都重新触发。
  const sessionInvalid = useRef(options.onSessionInvalid);
  sessionInvalid.current = options.onSessionInvalid;

  const reset = useCallback(() => {
    generation.current += 1;
    inFlight.current = false;
    setState(INITIAL);
  }, []);

  const seed = useCallback((page: { items: AnnouncementReceipt[]; nextBefore: string | null }) => {
    // 自增代次：任何在登录前发出的请求都不该再覆盖这份数据。
    generation.current += 1;
    inFlight.current = false;
    setState({
      items: page.items,
      nextBefore: page.nextBefore,
      loading: false,
      loadingMore: false,
      error: '',
      loaded: true,
    });
  }, []);

  const refresh = useCallback(async () => {
    generation.current += 1;
    const mine = generation.current;
    inFlight.current = true;
    setState((previous) => ({ ...previous, loading: true, error: '' }));
    try {
      const page = await source.history();
      if (generation.current !== mine) return;
      setState({
        items: page.items,
        nextBefore: page.nextBefore,
        loading: false,
        loadingMore: false,
        error: '',
        loaded: true,
      });
    } catch (error) {
      if (generation.current !== mine) return;
      if (isSessionInvalid(error)) {
        // 先复位加载态再交给上层：登出不一定立刻卸载本组件，
        // 留着 loading=true 会让界面卡在骨架屏上。
        setState((previous) => ({ ...previous, loading: false, loadingMore: false }));
        sessionInvalid.current();
        return;
      }
      setState((previous) => ({
        ...previous,
        loading: false,
        loadingMore: false,
        error: error instanceof Error ? error.message : '发布记录加载失败',
      }));
    } finally {
      if (generation.current === mine) inFlight.current = false;
    }
  }, [source]);

  const loadMore = useCallback(async () => {
    // 三个前置条件缺一不可：没有在飞行中的请求、有下一页游标、当前没有加载首屏。
    if (inFlight.current || state.nextBefore === null || state.loading) return;
    const mine = generation.current;
    const cursor = state.nextBefore;
    inFlight.current = true;
    setState((previous) => ({ ...previous, loadingMore: true, error: '' }));
    try {
      const page = await source.history(cursor);
      if (generation.current !== mine) return;
      setState((previous) => ({
        // 追加而不是覆盖；去重兜底防止服务端游标实现变化时出现重复行。
        items: [...previous.items, ...page.items.filter((row) => !previous.items.some((it) => it.id === row.id))],
        nextBefore: page.nextBefore,
        loading: false,
        loadingMore: false,
        error: '',
        loaded: true,
      }));
    } catch (error) {
      if (generation.current !== mine) return;
      if (isSessionInvalid(error)) {
        // 同上：加载态必须先复位，否则「加载更多」按钮会一直转圈。
        setState((previous) => ({ ...previous, loading: false, loadingMore: false }));
        sessionInvalid.current();
        return;
      }
      setState((previous) => ({
        ...previous,
        loadingMore: false,
        error: error instanceof Error ? error.message : '发布记录加载失败',
      }));
    } finally {
      if (generation.current === mine) inFlight.current = false;
    }
  }, [source, state.nextBefore, state.loading]);

  return { ...state, refresh, loadMore, reset, seed };
}
