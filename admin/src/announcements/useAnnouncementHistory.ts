/** 公告首屏与登录权限检查共用，翻页替换整页，刷新优先于在途翻页。 */
import { useCallback, useRef, useState } from 'react';
import { PAGE_SIZE } from '../api/page';
import { isSessionInvalid } from '../api/client';
import type { AnnouncementPage } from '../api/endpoints';

export interface HistoryState extends AnnouncementPage {
  loading: boolean;
  error: string;
  loaded: boolean;
}

export interface HistorySource {
  history(page?: number): Promise<AnnouncementPage>;
}

export interface HistoryController extends HistoryState {
  refresh(): Promise<void>;
  goTo(page: number): Promise<void>;
  reset(): void;
  seed(page: AnnouncementPage): void;
}

const INITIAL: HistoryState = {
  items: [], page: 1, total: 0, loading: false, error: '', loaded: false,
};

function loadedPage(page: AnnouncementPage): HistoryState {
  return { ...INITIAL, ...page, loaded: true };
}

export interface HistoryOptions {
  initialPage?: AnnouncementPage;
  /** 会话失效时的回调：401/403 不该显示成「加载失败」。 */
  onSessionInvalid: () => void;
}

export function useAnnouncementHistory(
  source: HistorySource,
  options: HistoryOptions,
): HistoryController {
  const [state, setState] = useState<HistoryState>(() =>
    options.initialPage === undefined ? INITIAL : loadedPage(options.initialPage),
  );
  const generation = useRef(0);
  const inFlight = useRef(false);

  // 回调放进 ref，而不是让 refresh/goTo 依赖 options 对象。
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

  const seed = useCallback((page: AnnouncementPage) => {
    // 自增代次：任何在登录前发出的请求都不该再覆盖这份数据。
    generation.current += 1;
    inFlight.current = false;
    setState(loadedPage(page));
  }, []);

  const load = useCallback(async (number: number) => {
    generation.current += 1;
    const mine = generation.current;
    inFlight.current = true;
    setState((previous) => ({ ...previous, loading: true, error: '' }));
    try {
      const page = await source.history(number);
      if (generation.current !== mine) return;
      setState(loadedPage(page));
    } catch (error) {
      if (generation.current !== mine) return;
      if (isSessionInvalid(error)) {
        // 先复位加载态再交给上层：登出不一定立刻卸载本组件，
        // 留着 loading=true 会让界面卡在骨架屏上。
        setState((previous) => ({ ...previous, loading: false }));
        sessionInvalid.current();
        return;
      }
      setState((previous) => ({
        ...previous,
        loading: false,
        error: error instanceof Error ? error.message : '发布记录加载失败',
      }));
    } finally {
      if (generation.current === mine) inFlight.current = false;
    }
  }, [source]);

  const refresh = useCallback(() => load(1), [load]);
  const goTo = useCallback(async (page: number) => {
    if (inFlight.current || page === state.page || page < 1 || page > Math.ceil(state.total / PAGE_SIZE)) return;
    await load(page);
  }, [load, state.page, state.total]);

  return { ...state, refresh, goTo, reset, seed };
}
