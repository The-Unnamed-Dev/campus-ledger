import { useCallback, useRef, useState } from 'react';
import { ApiClient, newIdempotencyKey } from '../api/client';
import { createEndpoints, type AnnouncementPage, type Endpoints } from '../api/endpoints';
import { PendingPublishes } from '../announcements/pending';

export interface AdminSession {
  id: number;
  userId: string;
  account: string;
  nickname: string | null;
  endpoints: Endpoints;
  initialHistory: AnnouncementPage;
  isCurrent(): boolean;
  signOut(reason: string): void;
}

export interface SessionOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function useSession(options: SessionOptions = {}) {
  const { baseUrl, fetchImpl } = options;
  const [session, setSession] = useState<AdminSession | null>(null);
  const [notice, setNotice] = useState('');
  const [pending] = useState(() => new PendingPublishes(newIdempotencyKey));
  const sessionId = useRef(0);
  const currentId = useRef<number | null>(null);
  const signingIn = useRef(false);

  const signIn = useCallback(async ({ account, password }: { account: string; password: string }) => {
    if (signingIn.current || currentId.current !== null) return;
    signingIn.current = true;
    // 每次登录拥有独立的 HTTP 客户端，旧请求始终与自己的令牌绑定。
    const client = new ApiClient({
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    });
    const endpoints = createEndpoints(client);
    try {
      const { token } = await endpoints.login(account, password, newIdempotencyKey());
      client.setToken(token);
      try {
        const { userId, account: selfAccount, nickname } = await endpoints.me();
        if (typeof userId !== 'string' || userId === '' ||
          typeof selfAccount !== 'string' || selfAccount === '' ||
          (nickname !== null && typeof nickname !== 'string')) {
          throw new Error('无法确认管理员账号');
        }

        // 首屏记录同时由服务端确认管理权限，成功前保持在登录页。
        const initialHistory = await endpoints.history();
        const id = ++sessionId.current;
        const isCurrent = () => currentId.current === id;
        currentId.current = id;
        setSession({
          id,
          userId,
          account: selfAccount,
          nickname,
          endpoints,
          initialHistory,
          isCurrent,
          signOut(reason) {
            if (!isCurrent()) return;
            currentId.current = null;
            client.setToken(null);
            setSession(null);
            setNotice(reason);
            void endpoints.logout(token);
          },
        });
        setNotice('');
      } catch (error) {
        client.setToken(null);
        void endpoints.logout(token);
        throw error;
      }
    } finally {
      signingIn.current = false;
    }
  }, [baseUrl, fetchImpl]);

  return { session, pending, notice, signIn };
}
