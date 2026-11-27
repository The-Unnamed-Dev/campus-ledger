/**
 * 会话状态。
 *
 * 令牌只存在于内存（ADR-03 §2.2 第 5 条）：刷新页面即登出，不做 localStorage 持久化。
 * 这样做的代价是每次刷新都要重新登录，收益是令牌不会留在磁盘上被其他页面或
 * 浏览器扩展读取——管理端是低频使用的工具，这个交换是划算的。
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { ApiClient, isSessionInvalid } from '../api/client';
import { createEndpoints, type Endpoints } from '../api/endpoints';
import { PendingPublishes } from '../announcements/pending';

export interface SessionState {
  readonly client: ApiClient;
  readonly endpoints: Endpoints;
  /** 待确认公告表；按管理员用户 ID 归档，随会话生命周期存在。 */
  readonly pending: PendingPublishes;
  readonly userId: string | null;
}

export interface UseSession {
  state: SessionState;
  /**
   * 登录、确认身份，并在进入管理界面之前完成一次管理权限校验。
   *
   * 权限校验由服务端判定：`verify` 回调必须调用一个要求 `admin` 角色的接口，
   * 普通账号会在这里拿到 403，登录整体失败，界面不会进入管理态。
   * `verify` 的返回值原样返回给调用方——管理端把首屏数据从这里带回，
   * 避免「先校验、再重新拉一次」的重复请求。
   */
  signIn<T>(account: string, password: string, verify?: (endpoints: Endpoints) => Promise<T>): Promise<{ userId: string; verified: T | undefined }>;
  signOut(reason: string): Promise<void>;
  /** 记录一条非会话原因的状态提示（例如已退出）。 */
  notice: string;
  setNotice: (message: string) => void;
}

export interface SessionOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function useSession(options: SessionOptions = {}): UseSession {
  // client 与 pending 必须跨渲染稳定：换实例会让令牌与幂等键一起丢失。
  const ref = useRef<{ client: ApiClient; endpoints: Endpoints; pending: PendingPublishes } | null>(null);
  if (ref.current === null) {
    const client = new ApiClient({
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    ref.current = {
      client,
      endpoints: createEndpoints(client),
      pending: new PendingPublishes(() => crypto.randomUUID()),
    };
  }
  const stable = ref.current;

  const [userId, setUserId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const signIn = useCallback(
    async <T,>(
      account: string,
      password: string,
      verify?: (endpoints: Endpoints) => Promise<T>,
    ): Promise<{ userId: string; verified: T | undefined }> => {
      const { token } = await stable.endpoints.login(account, password, crypto.randomUUID());
      stable.client.setToken(token);
      try {
        const identity = await stable.endpoints.me();
        if (typeof identity.userId !== 'string' || identity.userId === '') {
          throw new Error('无法确认管理员账号');
        }
        // 权限校验必须在进入管理界面之前完成，且由服务端判定（ADR-03 §3.2）。
        const verified = verify === undefined ? undefined : await verify(stable.endpoints);
        setUserId(identity.userId);
        return { userId: identity.userId, verified };
      } catch (error) {
        // 令牌拿到了但身份或权限没确认：不能进入已登录状态，
        // 否则后续请求会带着一个不该用的令牌继续跑。
        stable.client.setToken(null);
        throw error;
      }
    },
    [stable],
  );

  const signOut = useCallback(
    async (reason: string): Promise<void> => {
      // 先取出令牌再清空：撤销会话必须带着即将失效的那个令牌。
      // 顺序反了的话登出请求会是无凭据的，服务端 401，会话一直留到自然过期。
      const token = stable.client.getToken();
      stable.client.setToken(null);
      setUserId(null);
      setNotice(reason);
      if (token !== null) await stable.endpoints.logout(token);
    },
    [stable],
  );

  const state = useMemo<SessionState>(
    () => ({ client: stable.client, endpoints: stable.endpoints, pending: stable.pending, userId }),
    [stable, userId],
  );

  return { state, signIn, signOut, notice, setNotice };
}

export { isSessionInvalid };
