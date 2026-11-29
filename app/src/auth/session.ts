import { ApiClient, ApiError } from '../api/client';
import { CampusExchangeReceipt, CheckInReceipt, Credential, emptyVault, PhoneOperationReceipt, SecureStore, Vault } from './vault';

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
  private passwordWrites = new Map<symbol, string>();
  private invalidPasswordTokens = new Set<string>();
  private reportCleanup = Promise.resolve();
  private state: SessionState = { status: 'restoring', pending: 0 };
  constructor(
    readonly baseUrl: string,
    private store: SecureStore,
    private fetchImpl?: typeof fetch,
    private clearPrivateData: () => Promise<void> = async () => {},
    private clearReportData: () => Promise<void> = async () => {},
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
  private endReportSession() {
    this.reportCleanup = this.clearReportData();
    this.reportCleanup.catch(() => undefined);
    return this.reportCleanup;
  }
  waitForReportCleanup() {
    return this.reportCleanup;
  }
  private rotate(endReports = true) {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
    if (endReports) this.endReportSession();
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
  private credentialClient(
    value: Credential,
    epoch?: number,
    interactive = false,
  ) {
    return new ApiClient({
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      beforeRequest: () => {
        if (
          epoch !== undefined &&
          (this.epoch !== epoch ||
            (interactive && this.passwordPending(value.token)))
        ) {
          throw new ApiError(
            'SESSION_UNCONFIRMED',
            '会话已改变或密码操作尚未确认',
          );
        }
      },
      tokenProvider: () => {
        if (epoch !== undefined && this.epoch !== epoch) {
          throw new Error('会话已改变');
        }
        if (interactive && this.passwordPending(value.token)) {
          throw new Error('密码操作尚未确认');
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
              const invalidationEpoch = this.epoch;
              this.mustClear = true;
              this.publish({
                status: 'blocked',
                notice: '正在清理失效会话',
              });
              try {
                await this.reportCleanup;
                await this.save(vault =>
                  vault.active?.token === value.token
                    ? { ...vault, active: undefined }
                    : vault,
                );
                await this.clearPrivateData();
                if (this.epoch !== invalidationEpoch) {
                  return;
                }
                this.mustClear = false;
                this.publish({
                  status: 'guest',
                  notice: '登录已失效，请重新登录',
                });
              } catch {
                if (this.epoch !== invalidationEpoch) {
                  return;
                }
                this.publish({
                  status: 'blocked',
                  notice: '无法清理安全会话，请重试本机退出',
                });
              }
            },
    });
  }
  scope() {
    if (
      this.state.status !== 'authenticated' ||
      !this.vault.active ||
      this.passwordPending(this.vault.active.token)
    ) {
      throw new ApiError('SESSION_UNCONFIRMED', '请先确认登录状态');
    }
    const epoch = this.epoch;
    return {
      client: this.credentialClient(this.vault.active, epoch, true),
      signal: this.controller.signal,
      current: () =>
        epoch === this.epoch && this.state.status === 'authenticated',
      token: this.vault.active.token,
    };
  }
  reportScope() {
    const scope = this.scope();
    return { ...scope, expiresAt: this.vault.active?.expiresAt ?? '' };
  }
  version() {
    const epoch = this.epoch;
    return () => epoch === this.epoch;
  }
  private passwordPending(token: string) {
    return (
      (this.vault.active?.token === token &&
        !!this.vault.active.passwordWrite) ||
      this.invalidPasswordTokens.has(token) ||
      [...this.passwordWrites.values()].includes(token)
    );
  }
  beginPasswordWrite(kind: 'change' | 'reset', key: string) {
    const credential = this.vault.active;
    if (
      credential &&
      [...this.passwordWrites.values()].includes(credential.token)
    ) {
      throw new Error('原密码操作仍在处理中，请等待结果');
    }
    if (
      credential?.passwordWrite &&
      (credential.passwordWrite.kind !== kind ||
        credential.passwordWrite.key !== key)
    ) {
      throw new Error('原密码操作尚未确认，请退出本机后重新登录');
    }
    const id = Symbol();
    if (credential) {
      this.passwordWrites.set(id, credential.token);
      // 同步取消已经取到令牌、但尚未发出的普通请求，关闭 tokenProvider 与 fetch 之间的窗口。
      this.rotate();
    }
    const epoch = this.epoch;
    let finished = false;
    const ownsCredential = () =>
      !!credential && this.vault.active?.token === credential.token;
    // 发出密码写入前持久化非秘密操作身份；进程重启不能抹掉会话的不确定性。
    const ready = credential
      ? this.save(vault => {
          if (vault.active?.token !== credential.token) {
            throw new Error('会话已改变');
          }
          return {
            ...vault,
            active: { ...vault.active, passwordWrite: { kind, key } },
          };
        }).catch(error => {
          this.passwordWrites.delete(id);
          this.requireConfirmation(ownsCredential);
          throw error;
        })
      : Promise.resolve();
    return {
      ready,
      signal: this.controller.signal,
      // 仅供该次密码写入；普通 scope 包括已捕获的 client 均受在途操作门禁约束。
      client: credential
        ? this.credentialClient(credential, epoch)
        : this.publicClient(),
      cancel: () => this.requireConfirmation(ownsCredential),
      finish: async (outcome: 'success' | 'rejected' | 'unknown', notice = '密码已更新，请重新登录') => {
        if (finished) {
          return;
        }
        finished = true;
        this.passwordWrites.delete(id);
        if (outcome === 'success' && credential) {
          this.invalidPasswordTokens.add(credential.token);
          // 凭据身份决定失效范围；epoch 变过但仍持有原令牌时也必须停用。
          if (ownsCredential()) {
            await this.logout(notice);
          }
        } else if (outcome === 'unknown') {
          this.requireConfirmation(ownsCredential);
        } else if (outcome === 'rejected' && credential) {
          try {
            await this.save(vault => {
              if (
                vault.active?.token !== credential.token ||
                vault.active.passwordWrite?.key !== key ||
                vault.active.passwordWrite.kind !== kind
              ) {
                return vault;
              }
              const active = { ...vault.active };
              delete active.passwordWrite;
              return { ...vault, active };
            });
          } catch (error) {
            this.requireConfirmation(ownsCredential);
            throw error;
          }
        }
      },
    };
  }
  requireConfirmation(current: () => boolean) {
    if (current() && this.vault.active) {
      this.rotate();
      this.publish({
        status: 'blocked',
        notice: '密码操作结果尚未确认，请确认原操作或退出本机后重新登录',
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
    this.rotate(false);
    const epoch = this.epoch;
    this.publish({ status: 'restoring' });
    try {
      await this.queue.catch(() => undefined);
      await this.clearPrivateData();
      const restored = await this.store.read().catch(async () => {
        this.storageUnreadable = true;
        await this.endReportSession();
        throw new Error('安全会话无法读取');
      });
      if (epoch !== this.epoch) {
        return;
      }
      this.vault = restored;
      this.storageUnreadable = false;
      const active = this.vault.active;
      if (!active) {
        await this.endReportSession();
        if (epoch !== this.epoch) return;
        this.publish({ status: 'guest' });
        return;
      }
      if (this.passwordPending(active.token)) {
        await this.endReportSession();
        if (epoch !== this.epoch) return;
        this.publish({
          status: 'blocked',
          notice:
            '原凭据的密码操作仍待完成，请等待原操作结果或退出本机后重新登录',
        });
        return;
      }
      if (Date.parse(active.expiresAt) <= Date.now()) {
        await this.endReportSession();
        if (epoch !== this.epoch) return;
        await this.save(vault => ({ ...vault, active: undefined }));
        if (epoch !== this.epoch) return;
        this.publish({ status: 'guest', notice: '登录已过期，请重新登录' });
        return;
      }
      const me = await this.credentialClient(active, epoch).get<{
        userId: string;
      }>('/auth/me', { signal: this.controller.signal });
      if (epoch === this.epoch && !this.passwordPending(active.token)) {
        this.publish({ status: 'authenticated', userId: me.userId });
      } else if (epoch === this.epoch) {
        this.publish({
          status: 'blocked',
          notice: '原凭据的密码操作尚未完成，请退出本机后重新登录',
        });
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
      await this.reportCleanup.catch(() => {
        this.mustClear = true;
        this.publish({ status: 'blocked', notice: '无法清理旧报表，请重试退出' });
        throw new Error('无法清理旧报表，请重试退出');
      });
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
      if (epoch === this.epoch && !this.passwordPending(issued.token)) {
        this.publish({ status: 'authenticated', userId: me.userId });
      } else if (epoch === this.epoch) {
        this.publish({
          status: 'blocked',
          notice: '原凭据的密码操作尚未完成，请退出本机后重新登录',
        });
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
      await this.reportCleanup;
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
        notice: pending.length ? undefined : this.state.notice,
      });
    }
  }
  phoneReceipt(userId: string) {
    return this.vault.phoneReceipts?.find(item => item.userId === userId);
  }
  campusExchangeReceipt(userId: string) {
    return this.vault.campusExchangeReceipts?.find(item => item.userId === userId);
  }
  async rememberCampusExchange(receipt: CampusExchangeReceipt, current: () => boolean) {
    await this.save(vault => {
      if (!current()) throw new Error('会话已改变，请重新登录后操作');
      if (vault.campusExchangeReceipts?.some(item => item.userId === receipt.userId)) {
        throw new Error('上次兑换结果尚未确认，请重试原操作');
      }
      return { ...vault, campusExchangeReceipts: [...(vault.campusExchangeReceipts ?? []), receipt] };
    });
  }
  async clearCampusExchange(userId: string, key: string) {
    await this.save(vault => ({ ...vault,
      campusExchangeReceipts: vault.campusExchangeReceipts?.filter(item => item.userId !== userId || item.key !== key),
    }));
  }
  checkInReceipt(userId: string) {
    return this.vault.checkInReceipts?.find(item => item.userId === userId);
  }
  async rememberCheckIn(receipt: CheckInReceipt, current: () => boolean) {
    await this.save(vault => {
      if (!current()) throw new Error('会话已改变，请重新登录后操作');
      if (vault.checkInReceipts?.some(item => item.userId === receipt.userId)) {
        throw new Error('上次签到结果尚未确认，请重试原操作');
      }
      return { ...vault, checkInReceipts: [...(vault.checkInReceipts ?? []), receipt] };
    });
  }
  async clearCheckIn(userId: string, key: string) {
    await this.save(vault => ({ ...vault,
      checkInReceipts: vault.checkInReceipts?.filter(item => item.userId !== userId || item.key !== key),
    }));
  }
  async archiveCheckIn(receipt: CheckInReceipt, current: () => boolean) {
    await this.save(vault => {
      if (!current()) throw new Error('会话已改变，请重新登录后操作');
      const saved = vault.checkInReceipts?.find(item => item.userId === receipt.userId && item.key === receipt.key);
      if (!saved) throw new Error('旧签到记录已改变，请重新核对');
      return { ...vault,
        archivedCheckInReceipts: [...(vault.archivedCheckInReceipts ?? []), saved],
        checkInReceipts: vault.checkInReceipts?.filter(item => item !== saved),
      };
    });
  }
  async rememberPhoneReceipt(receipt: PhoneOperationReceipt, current: () => boolean) {
    await this.save(vault => {
      if (!current()) {
        throw new Error('会话已改变，请重新登录后操作');
      }
      if (vault.phoneReceipts?.some(item => item.userId === receipt.userId)) {
        throw new Error('上次账号安全操作结果尚未确认，请先查询原操作结果');
      }
      return { ...vault, phoneReceipts: [...(vault.phoneReceipts ?? []), receipt] };
    });
  }
  async clearPhoneReceipt(userId: string, key: string) {
    await this.save(vault => ({
      ...vault,
      phoneReceipts: vault.phoneReceipts?.filter(item => item.userId !== userId || item.key !== key),
    }));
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
