import { ApiClient, ApiError } from '../api/client';
import { Credential, emptyVault, SecureStore, Vault } from './vault';

function uniqueCredentials(values: Credential[]) {
  return Array.from(
    new Map(values.map(value => [value.token, value])).values(),
  );
}

export type SessionState = {
  status: 'restoring' | 'guest' | 'authenticated' | 'blocked';
  userId?: string;
  notice?: string;
  pending: number;
};

export class SessionManager {
  private vault: Vault = emptyVault();
  private epoch = 0;
  private controller = new AbortController();
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private loginBusy = false;
  private mustClear = false;
  private storageUnreadable = false;
  private revocationBacklog: Credential[] = [];
  private state: SessionState = { status: 'restoring', pending: 0 };
  constructor(
    readonly baseUrl: string,
    private store: SecureStore,
    private fetchImpl?: typeof fetch,
    private clearPrivateData: () => Promise<void> = async () => {},
  ) {}
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private publish(state: Omit<SessionState, 'pending'>) {
    this.state = {
      ...state,
      pending: uniqueCredentials([
        ...this.vault.revocations,
        ...this.revocationBacklog,
      ]).length,
    };
    this.listeners.forEach(fn => fn());
  }
  private rotate() {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
  }
  private save(update: (vault: Vault) => Vault): Promise<void> {
    const task = this.queue
      .catch(() => undefined)
      .then(async () => {
        const next = update(this.vault);
        try {
          await this.store.write(next);
        } catch {
          throw new Error('安全会话保存失败，请重试');
        }
        this.vault = next;
      });
    this.queue = task;
    return task;
  }
  publicClient() {
    return new ApiClient({ baseUrl: this.baseUrl, fetchImpl: this.fetchImpl });
  }
  private credentialClient(value: Credential, epoch?: number) {
    return new ApiClient({
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      tokenProvider: () => {
        if (epoch !== undefined && this.epoch !== epoch) {
          throw new Error('会话已改变');
        }
        return value.token;
      },
      onUnauthorized:
        epoch === undefined
          ? undefined
          : async () => {
              if (epoch !== this.epoch) {
                return;
              }
              this.rotate();
              this.mustClear = true;
              this.publish({
                status: 'blocked',
                notice: '正在清理失效会话',
              });
              try {
                await this.save(vault => ({ ...vault, active: undefined }));
                await this.clearPrivateData();
                this.mustClear = false;
                this.publish({
                  status: 'guest',
                  notice: '登录已失效，请重新登录',
                });
              } catch {
                this.publish({
                  status: 'blocked',
                  notice: '无法清理安全会话，请重试本机退出',
                });
              }
            },
    });
  }
  scope() {
    if (this.state.status !== 'authenticated' || !this.vault.active) {
      throw new ApiError('SESSION_UNCONFIRMED', '请先确认登录状态');
    }
    const epoch = this.epoch;
    return {
      client: this.credentialClient(this.vault.active, epoch),
      signal: this.controller.signal,
      current: () =>
        epoch === this.epoch && this.state.status === 'authenticated',
      token: this.vault.active.token,
    };
  }
  version() {
    const epoch = this.epoch;
    return () => epoch === this.epoch;
  }
  requireConfirmation(current: () => boolean) {
    if (current() && this.vault.active) {
      this.rotate();
      this.publish({
        status: 'blocked',
        notice: '密码操作结果尚未确认，请重新确认登录状态或退出本机账户',
      });
    }
  }
  blockForImageCleanup() {
    this.rotate();
    this.mustClear = true;
    this.publish({
      status: 'blocked',
      notice: '私有图片清理失败，请重试退出本机账户',
    });
  }
  async restore() {
    if (this.mustClear) {
      await this.logout();
      return;
    }
    this.rotate();
    const epoch = this.epoch;
    this.publish({ status: 'restoring' });
    try {
      await this.queue.catch(() => undefined);
      await this.clearPrivateData();
      const restored = await this.store.read().catch(() => {
        this.storageUnreadable = true;
        throw new Error('安全会话无法读取');
      });
      if (epoch !== this.epoch) {
        return;
      }
      this.vault = restored;
      this.storageUnreadable = false;
      const active = this.vault.active;
      if (!active) {
        this.publish({ status: 'guest' });
        return;
      }
      if (Date.parse(active.expiresAt) <= Date.now()) {
        await this.save(vault => ({ ...vault, active: undefined }));
        this.publish({ status: 'guest', notice: '登录已过期，请重新登录' });
        return;
      }
      const me = await this.credentialClient(active, epoch).get<{
        userId: string;
      }>('/auth/me', { signal: this.controller.signal });
      if (epoch === this.epoch) {
        this.publish({ status: 'authenticated', userId: me.userId });
      }
    } catch {
      if (epoch === this.epoch) {
        this.publish({
          status: 'blocked',
          notice: '暂时无法确认登录状态，请重试或退出本机账户',
        });
      }
    }
  }
  async login(body: { account: string; password: string }, key: string) {
    if (this.loginBusy || this.state.status !== 'guest') {
      throw new Error('请等待当前登录操作结束');
    }
    this.loginBusy = true;
    this.rotate();
    const epoch = this.epoch;
    let issued: Credential | undefined;
    try {
      issued = await this.publicClient().post<Credential>('/auth/login', body, {
        headers: { 'Idempotency-Key': key },
      });
      if (
        !/^[A-Za-z0-9_-]{43}$/.test(issued.token) ||
        !Number.isFinite(Date.parse(issued.expiresAt))
      ) {
        throw new Error('登录响应无效');
      }
      if (epoch !== this.epoch) {
        throw new Error('登录操作已结束');
      }
      await this.save(vault => ({ ...vault, active: issued }));
      await this.clearPrivateData();
      const me = await this.credentialClient(issued, epoch).get<{
        userId: string;
      }>('/auth/me');
      if (epoch === this.epoch) {
        this.publish({ status: 'authenticated', userId: me.userId });
      }
    } catch (error) {
      if (issued) {
        this.mustClear = true;
        this.revocationBacklog = uniqueCredentials([
          ...this.revocationBacklog,
          issued,
        ]);
        this.publish({ status: 'blocked', notice: '正在清理未确认的登录会话' });
        try {
          await this.save(vault => ({
            ...vault,
            active: undefined,
            revocations: uniqueCredentials([
              ...vault.revocations,
              ...this.revocationBacklog,
            ]),
          }));
          this.mustClear = false;
        } catch {
          // 即使本机保存失败，也继续尝试服务端撤销。
        }
        try {
          await this.revokePending();
          await this.clearPrivateData();
        } catch {
          this.mustClear = true;
        }
        if (this.mustClear) {
          this.publish({
            status: 'blocked',
            notice: '会话保存或撤销未确认，请重试本机退出',
          });
        } else if (epoch === this.epoch) {
          this.publish({ status: 'guest', notice: '登录未完成，请重试' });
        }
      }
      throw error;
    } finally {
      this.loginBusy = false;
    }
  }
  async logout(reason?: string) {
    const unreadable = this.storageUnreadable;
    const active = this.vault.active;
    this.rotate();
    this.mustClear = true;
    this.publish({ status: 'blocked', notice: '正在清理本机会话' });
    // epoch 和 blocked 立即停用交互会话；持久化状态只在同一队列内变更。
    if (active) {
      this.revocationBacklog = uniqueCredentials([
        ...this.revocationBacklog,
        active,
      ]);
    }
    try {
      if (this.storageUnreadable) {
        if (!this.store.reset) {
          throw new Error('安全存储无法重置');
        }
        await this.store.reset();
        this.storageUnreadable = false;
      }
      await this.save(vault => ({
        ...vault,
        active: undefined,
        revocations: uniqueCredentials([
          ...vault.revocations,
          ...this.revocationBacklog,
          ...(vault.active ? [vault.active] : []),
        ]),
      }));
      await this.clearPrivateData();
      this.mustClear = false;
      this.publish({
        status: 'guest',
        notice: '已退出本机，正在确认服务端撤销',
      });
      await this.revokePending();
      if (unreadable && this.state.status === 'guest') {
        this.publish({
          ...this.state,
          notice: '已清除不可用的本机凭据，旧服务端会话撤销尚未确认',
        });
      }
      if (reason && this.state.status === 'guest') {
        this.publish({
          ...this.state,
          notice: `${reason}${
            this.vault.revocations.length ? '；服务端撤销尚未确认' : ''
          }`,
        });
      }
    } catch {
      this.publish({
        status: 'blocked',
        notice: '本机凭据清理未确认，请重试退出',
      });
    }
  }
  async revokePending() {
    const epoch = this.epoch;
    const pending = uniqueCredentials([
      ...this.vault.revocations,
      ...this.revocationBacklog,
    ]);
    for (const value of pending) {
      if (Date.parse(value.expiresAt) > Date.now()) {
        try {
          await this.credentialClient(value).post('/auth/logout');
        } catch {
          if (epoch === this.epoch) {
            this.publish({
              ...this.state,
              notice: '已退出本机，服务端撤销尚未确认，可重试',
            });
          }
          return;
        }
      }
      await this.save(vault => ({
        ...vault,
        revocations: vault.revocations.filter(
          item => item.token !== value.token,
        ),
      }));
      this.revocationBacklog = this.revocationBacklog.filter(
        item => item.token !== value.token,
      );
    }
    if (epoch === this.epoch) {
      this.publish({
        ...this.state,
        notice: pending.length
          ? '已退出本机，服务端会话已撤销'
          : this.state.notice,
      });
    }
  }
  async rememberChange(account: string, key: string) {
    await this.save(vault => ({
      ...vault,
      changes: [
        ...vault.changes.filter(item => item.account !== account),
        { account, key },
      ],
    }));
  }
  changeReceipt(account: string) {
    return this.vault.changes.find(item => item.account === account)?.key;
  }
  async clearChange(account: string, key?: string) {
    await this.save(vault => ({
      ...vault,
      changes: vault.changes.filter(
        item =>
          item.account !== account || (key !== undefined && item.key !== key),
      ),
    }));
  }
}
